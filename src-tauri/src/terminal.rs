use serde::Serialize;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
use tauri::{AppHandle, Emitter, State};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

const PROMPT_MARKER: &str = "__PD_PROMPT__";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionInfo {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub shell: String,
    pub alive: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOutputEvent {
    pub session_id: String,
    pub stream: String,
    pub text: String,
    pub cwd: Option<String>,
}

struct ActiveSession {
    info: TerminalSessionInfo,
    stdin: Mutex<ChildStdin>,
    child: Mutex<Child>,
    alive: Arc<AtomicBool>,
}

pub struct TerminalManager {
    app: RwLock<Option<AppHandle>>,
    sessions: Mutex<HashMap<String, Arc<ActiveSession>>>,
    seq: AtomicU64,
}

impl Default for TerminalManager {
    fn default() -> Self {
        Self {
            app: RwLock::new(None),
            sessions: Mutex::new(HashMap::new()),
            seq: AtomicU64::new(1),
        }
    }
}

fn resolve_initial_cwd(requested: Option<&str>) -> PathBuf {
    if let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(raw);
        if p.is_dir() {
            return p;
        }
        if let Some(parent) = p.parent().filter(|parent| parent.is_dir()) {
            return parent.to_path_buf();
        }
    }
    if let Ok(curr) = std::env::current_dir()
        && curr.is_dir()
    {
        return curr;
    }
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| PathBuf::from("."))
}

fn spawn_shell(cwd: &PathBuf) -> Result<(Child, &'static str), String> {
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoLogo", "-NoExit", "-Command", "-"])
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW);
        let child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start Windows PowerShell: {e}"))?;
        Ok((child, "Windows PowerShell"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let shell_bin = std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "/bin/sh".to_owned());
        let mut cmd = Command::new(&shell_bin);
        cmd.current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start shell ({shell_bin}): {e}"))?;
        Ok((child, "Shell"))
    }
}

fn emit_output(app: &RwLock<Option<AppHandle>>, event: TerminalOutputEvent) {
    if let Ok(guard) = app.read()
        && let Some(handle) = guard.as_ref()
    {
        let _ = handle.emit("terminal://output", event);
    }
}

fn init_shell_stdin(stdin: &mut ChildStdin) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let init = format!(
            "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [Console]::Out.WriteLine(\"{PROMPT_MARKER}$((Get-Location).Path)\"); [Console]::Out.Flush()\n"
        );
        stdin
            .write_all(init.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let init = format!("printf \"{PROMPT_MARKER}%s\\n\" \"$(pwd)\"\n");
        stdin
            .write_all(init.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|e| e.to_string())
    }
}

fn wrap_user_command(command: &str) -> String {
    let trimmed = command.trim_end_matches(['\r', '\n']);
    #[cfg(target_os = "windows")]
    {
        if trimmed.is_empty() {
            format!("[Console]::Out.WriteLine(\"{PROMPT_MARKER}$((Get-Location).Path)\"); [Console]::Out.Flush()\n")
        } else {
            format!(
                "{trimmed}\n[Console]::Out.WriteLine(\"{PROMPT_MARKER}$((Get-Location).Path)\"); [Console]::Out.Flush()\n"
            )
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if trimmed.is_empty() {
            format!("printf \"{PROMPT_MARKER}%s\\n\" \"$(pwd)\"\n")
        } else {
            format!("{trimmed}\nprintf \"{PROMPT_MARKER}%s\\n\" \"$(pwd)\"\n")
        }
    }
}

impl TerminalManager {
    pub fn attach_app(&self, app: AppHandle) {
        if let Ok(mut guard) = self.app.write() {
            *guard = Some(app);
        }
    }

    pub fn create_session(
        self: &Arc<Self>,
        title: Option<String>,
        cwd: Option<String>,
    ) -> Result<TerminalSessionInfo, String> {
        let num = self.seq.fetch_add(1, Ordering::Relaxed);
        let id = format!("term_{num}");
        let start_cwd = resolve_initial_cwd(cwd.as_deref());
        let cwd_str = start_cwd.to_string_lossy().into_owned();
        let (mut child, shell_name) = spawn_shell(&start_cwd)?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or("Could not attach terminal stdin.")?;
        let stdout = child
            .stdout
            .take()
            .ok_or("Could not attach terminal stdout.")?;
        let stderr = child
            .stderr
            .take()
            .ok_or("Could not attach terminal stderr.")?;

        init_shell_stdin(&mut stdin)?;

        let session_title = title
            .map(|t| t.trim().to_owned())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| format!("PowerShell {num}"));
        let info = TerminalSessionInfo {
            id: id.clone(),
            title: session_title,
            cwd: cwd_str.clone(),
            shell: shell_name.to_owned(),
            alive: true,
        };
        let alive = Arc::new(AtomicBool::new(true));
        let session = Arc::new(ActiveSession {
            info: info.clone(),
            stdin: Mutex::new(stdin),
            child: Mutex::new(child),
            alive: alive.clone(),
        });

        self.sessions
            .lock()
            .map_err(|_| "Terminal lock error.")?
            .insert(id.clone(), session.clone());

        let mgr_out = self.clone();
        let sid_out = id.clone();
        let alive_out = alive.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line_res in reader.lines() {
                match line_res {
                    Ok(line) => {
                        if let Some(new_cwd) = line.strip_prefix(PROMPT_MARKER) {
                            emit_output(
                                &mgr_out.app,
                                TerminalOutputEvent {
                                    session_id: sid_out.clone(),
                                    stream: "prompt".into(),
                                    text: String::new(),
                                    cwd: Some(new_cwd.trim().to_owned()),
                                },
                            );
                        } else {
                            emit_output(
                                &mgr_out.app,
                                TerminalOutputEvent {
                                    session_id: sid_out.clone(),
                                    stream: "stdout".into(),
                                    text: line,
                                    cwd: None,
                                },
                            );
                        }
                    }
                    Err(_) => break,
                }
            }
            alive_out.store(false, Ordering::Relaxed);
            emit_output(
                &mgr_out.app,
                TerminalOutputEvent {
                    session_id: sid_out,
                    stream: "exit".into(),
                    text: "Session ended.".into(),
                    cwd: None,
                },
            );
        });

        let mgr_err = self.clone();
        let sid_err = id;
        std::thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line_res in reader.lines() {
                match line_res {
                    Ok(line) => {
                        emit_output(
                            &mgr_err.app,
                            TerminalOutputEvent {
                                session_id: sid_err.clone(),
                                stream: "stderr".into(),
                                text: line,
                                cwd: None,
                            },
                        );
                    }
                    Err(_) => break,
                }
            }
        });

        Ok(info)
    }

    pub fn write_command(&self, session_id: &str, command: &str) -> Result<(), String> {
        let session = {
            let guard = self.sessions.lock().map_err(|_| "Terminal lock error.")?;
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Terminal session '{session_id}' not found."))?
        };
        if !session.alive.load(Ordering::Relaxed) {
            return Err("Terminal session has exited. Restart or open a new session.".into());
        }
        let payload = wrap_user_command(command);
        let mut stdin = session.stdin.lock().map_err(|_| "Terminal stdin locked.")?;
        stdin
            .write_all(payload.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("Failed writing to terminal: {e}"))
    }

    pub fn close_session(&self, session_id: &str) -> Result<(), String> {
        let removed = self
            .sessions
            .lock()
            .map_err(|_| "Terminal lock error.")?
            .remove(session_id);
        if let Some(session) = removed {
            session.alive.store(false, Ordering::Relaxed);
            if let Ok(mut child) = session.child.lock() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        Ok(())
    }

    pub fn list_sessions(&self) -> Vec<TerminalSessionInfo> {
        let Ok(guard) = self.sessions.lock() else {
            return Vec::new();
        };
        guard
            .values()
            .map(|s| {
                let mut info = s.info.clone();
                info.alive = s.alive.load(Ordering::Relaxed);
                info
            })
            .collect()
    }
}

#[tauri::command]
pub fn terminal_create(
    mgr: State<'_, Arc<TerminalManager>>,
    title: Option<String>,
    cwd: Option<String>,
) -> Result<TerminalSessionInfo, String> {
    mgr.create_session(title, cwd)
}

#[tauri::command]
pub fn terminal_write(
    mgr: State<'_, Arc<TerminalManager>>,
    session_id: String,
    command: String,
) -> Result<(), String> {
    mgr.write_command(&session_id, &command)
}

#[tauri::command]
pub fn terminal_close(
    mgr: State<'_, Arc<TerminalManager>>,
    session_id: String,
) -> Result<(), String> {
    mgr.close_session(&session_id)
}

#[tauri::command]
pub fn terminal_list(mgr: State<'_, Arc<TerminalManager>>) -> Vec<TerminalSessionInfo> {
    mgr.list_sessions()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_session_creates_writes_and_closes_cleanly() {
        let mgr = Arc::new(TerminalManager::default());
        let info = mgr.create_session(Some("Test PS".into()), None).unwrap();
        assert!(info.id.starts_with("term_"));
        assert!(info.alive);
        assert_eq!(mgr.list_sessions().len(), 1);
        mgr.write_command(&info.id, "Write-Output 'postdove_term_ok'")
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(250));
        mgr.close_session(&info.id).unwrap();
        assert_eq!(mgr.list_sessions().len(), 0);
    }
}
