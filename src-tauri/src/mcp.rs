use base64::{Engine, engine::general_purpose::STANDARD};
use postdove::studio::{MultipartField, Sandbox, StudioRequest, StudioResponse};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    net::{Ipv4Addr, SocketAddr, SocketAddrV4},
    path::{Path, PathBuf},
    sync::{
        Arc, RwLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tauri::{AppHandle, Emitter, State};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Mutex, Semaphore, mpsc},
    task::JoinHandle,
    time::timeout,
};

pub const PROTOCOL_VERSION: &str = "2025-11-25";
pub const DEFAULT_PORT: u16 = 46330;
const WRITE_TOOLS: &[&str] = &[
    "create_collection",
    "rename_collection",
    "move_collection",
    "duplicate_collection",
    "delete_collection",
    "create_request",
    "update_request",
    "duplicate_request",
    "delete_request",
    "create_environment",
    "update_environment",
    "duplicate_environment",
    "delete_environment",
    "set_environment_variable",
    "delete_environment_variable",
    "create_scenario",
    "update_scenario",
    "delete_scenario",
    "attach_scenario_image",
    "delete_scenario_image",
    "attach_scenario_attachment",
    "delete_scenario_attachment",
    "create_test_case",
    "update_test_case",
    "delete_test_case",
];
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES: usize = 1024 * 1024;
const MAX_LOG_ENTRIES: usize = 100;
const IO_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfig {
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub auto_start: bool,
    #[serde(default = "default_true")]
    pub auto_fallback_port: bool,
    #[serde(default = "default_true")]
    pub require_auth: bool,
    #[serde(default)]
    pub allow_write: bool,
    #[serde(default = "default_true")]
    pub mask_secrets: bool,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub disabled_tools: Option<Vec<String>>,
}

const fn default_port() -> u16 {
    DEFAULT_PORT
}

const fn default_true() -> bool {
    true
}

impl Default for McpConfig {
    fn default() -> Self {
        Self {
            port: DEFAULT_PORT,
            auto_start: false,
            auto_fallback_port: true,
            require_auth: true,
            allow_write: false,
            mask_secrets: true,
            token: String::new(),
            disabled_tools: None,
        }
    }
}

fn effective_disabled_tools(config: &McpConfig) -> Vec<String> {
    if let Some(list) = &config.disabled_tools {
        let mut out = Vec::new();
        for item in list {
            if !out.contains(item) {
                out.push(item.clone());
            }
        }
        return out;
    }
    if config.allow_write {
        Vec::new()
    } else {
        WRITE_TOOLS.iter().map(|s| (*s).to_owned()).collect()
    }
}

fn is_tool_enabled(config: &McpConfig, name: &str) -> bool {
    !effective_disabled_tools(config).iter().any(|t| t == name)
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnapshot {
    #[serde(default)]
    pub folders: Vec<Value>,
    #[serde(default)]
    pub requests: Vec<Value>,
    #[serde(default)]
    pub environments: Vec<Value>,
    #[serde(default)]
    pub active_env_id: String,
    #[serde(default)]
    pub active_request_id: Option<String>,
    #[serde(default)]
    pub test_scenarios: Vec<Value>,
    #[serde(default)]
    pub test_cases: Vec<Value>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpLogEntry {
    pub id: String,
    pub timestamp_ms: u64,
    pub transport: String,
    pub method: String,
    pub tool_name: Option<String>,
    pub ok: bool,
    pub duration_ms: u64,
    pub detail: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub running: bool,
    pub host: String,
    pub port: Option<u16>,
    pub preferred_port: u16,
    pub endpoint_url: Option<String>,
    pub sse_url: Option<String>,
    pub health_url: Option<String>,
    pub auto_start: bool,
    pub auto_fallback_port: bool,
    pub require_auth: bool,
    pub allow_write: bool,
    pub mask_secrets: bool,
    pub disabled_tools: Vec<String>,
    pub token: String,
    pub active_sessions: usize,
    pub last_error: Option<String>,
    pub logs: Vec<McpLogEntry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSelfTestResult {
    pub ok: bool,
    pub status_code: u16,
    pub latency_ms: u64,
    pub endpoint_url: String,
    pub protocol_version: String,
    pub tool_count: usize,
    pub detail: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigPatch {
    pub port: Option<u16>,
    pub auto_start: Option<bool>,
    pub auto_fallback_port: Option<bool>,
    pub require_auth: Option<bool>,
    pub allow_write: Option<bool>,
    pub mask_secrets: Option<bool>,
    pub disabled_tools: Option<Vec<String>>,
}

struct RunningServer {
    generation: u64,
    port: u16,
    task: JoinHandle<()>,
}

#[derive(Default)]
struct ServerRuntime {
    generation: u64,
    config: McpConfig,
    running: Option<RunningServer>,
    last_error: Option<String>,
}

struct SessionState {
    tx: Option<mpsc::UnboundedSender<String>>,
    initialized: bool,
}

pub struct Mcp {
    directory: PathBuf,
    sandbox: Sandbox,
    app: RwLock<Option<AppHandle>>,
    workspace: RwLock<WorkspaceSnapshot>,
    logs: Mutex<VecDeque<McpLogEntry>>,
    sessions: Mutex<HashMap<String, SessionState>>,
    runtime: Mutex<ServerRuntime>,
    seq: AtomicU64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// RFC 3339 UTC timestamp (`2026-12-19T08:15:30.123Z`) for epoch milliseconds,
/// the format the frontend stores for every other response.
fn iso_from_ms(ms: u64) -> String {
    let secs = ms / 1000;
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60,
        ms % 1000
    )
}

fn generate_token() -> Result<String, String> {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    let mut hex = String::with_capacity("pd_mcp_".len() + bytes.len() * 2);
    hex.push_str("pd_mcp_");
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

fn generate_id(prefix: &str, seq: u64) -> String {
    let mut bytes = [0u8; 6];
    let _ = getrandom::fill(&mut bytes);
    let mut out = format!("{prefix}_{seq}_");
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn token_matches(expected: &str, provided: &str) -> bool {
    !expected.is_empty() && bool::from(expected.as_bytes().ct_eq(provided.as_bytes()))
}

fn read_config(path: &Path) -> Result<Option<McpConfig>, String> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn is_loopback_host(header_value: &str) -> bool {
    let trimmed = header_value.trim();
    if trimmed.is_empty() {
        return true;
    }
    let host_only = if let Some(rest) = trimmed.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        trimmed.split(':').next().unwrap_or("")
    };
    matches!(
        host_only.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "::1"
    )
}

fn is_allowed_origin(origin: &str) -> bool {
    let lower = origin.trim().to_ascii_lowercase();
    if lower.is_empty() || lower == "null" {
        return true;
    }
    lower.starts_with("http://127.0.0.1")
        || lower.starts_with("http://localhost")
        || lower.starts_with("https://127.0.0.1")
        || lower.starts_with("https://localhost")
        || lower.starts_with("tauri://")
        || lower.starts_with("http://tauri.localhost")
        || lower.starts_with("https://tauri.localhost")
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char);
            }
            _ => {
                use std::fmt::Write;
                let _ = write!(&mut out, "%{byte:02X}");
            }
        }
    }
    out
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3])
                && let Ok(val) = u8::from_str_radix(hex, 16)
            {
                out.push(val);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query_params(target: &str) -> (&str, BTreeMap<String, String>) {
    let mut map = BTreeMap::new();
    let Some((path, query)) = target.split_once('?') else {
        return (target, map);
    };
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        map.insert(percent_decode(k), percent_decode(v));
    }
    (path, map)
}

fn interpolate(input: &str, vars: &HashMap<String, String>) -> String {
    if !input.contains("{{") || vars.is_empty() {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find("}}") else {
            out.push_str(&rest[start..]);
            return out;
        };
        let raw_key = after_open[..end].trim();
        let valid_key = !raw_key.is_empty()
            && raw_key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
        if valid_key && let Some(val) = vars.get(raw_key) {
            out.push_str(val);
        } else {
            out.push_str(&rest[start..start + 2 + end + 2]);
        }
        rest = &after_open[end + 2..];
    }
    out.push_str(rest);
    out
}

fn truncate_text(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_owned(), false);
    }
    let mut end = max_bytes;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_owned(), true)
}

fn collection_root_id(folders: &[Value], start_folder_id: &str) -> String {
    let mut by_id = HashMap::new();
    for folder in folders {
        if let Some(id) = folder["id"].as_str() {
            by_id.insert(id, folder);
        }
    }
    let mut current = start_folder_id;
    let mut visited = 0;
    while visited < 64 {
        visited += 1;
        let Some(folder) = by_id.get(current) else {
            break;
        };
        let Some(parent) = folder["desktopParent"].as_str().filter(|s| !s.is_empty()) else {
            return current.to_owned();
        };
        if !by_id.contains_key(parent) {
            return current.to_owned();
        }
        current = parent;
    }
    start_folder_id.to_owned()
}

fn effective_vars_for_request(
    workspace: &WorkspaceSnapshot,
    request: &Value,
    environment_id: Option<&str>,
) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let target_env_id = environment_id
        .filter(|id| !id.trim().is_empty())
        .unwrap_or(&workspace.active_env_id);

    let env = workspace
        .environments
        .iter()
        .find(|env| env["id"].as_str() == Some(target_env_id))
        .or_else(|| {
            workspace
                .environments
                .iter()
                .find(|env| env["name"].as_str() == Some(target_env_id))
        });

    let collection_profile = request["collectionProfile"].as_str().filter(|s| !s.is_empty());

    let insert_vars = |target: &mut HashMap<String, String>, arr: Option<&Vec<Value>>| {
        let Some(vars) = arr else {
            return;
        };
        for v in vars {
            if v["enabled"].as_bool() != Some(true) {
                continue;
            }
            let Some(key) = v["key"].as_str().map(str::trim).filter(|k| !k.is_empty()) else {
                continue;
            };
            let val = v["currentValue"]
                .as_str()
                .or_else(|| v["initialValue"].as_str())
                .unwrap_or("");
            target.insert(key.to_owned(), val.to_owned());
        }
    };

    let mut collection_vars = request["desktopVariables"].as_array().cloned();
    if collection_vars.is_none()
        && let Some(folder_id) = request["folderId"].as_str()
    {
        let root_id = collection_root_id(&workspace.folders, folder_id);
        if let Some(root) = workspace
            .folders
            .iter()
            .find(|f| f["id"].as_str() == Some(root_id.as_str()))
        {
            if let Some(profile_name) = collection_profile
                && let Some(arr) = root["collectionProfiles"][profile_name].as_array()
            {
                collection_vars = Some(arr.clone());
            } else if let Some(arr) = root["collectionVariables"].as_array() {
                collection_vars = Some(arr.clone());
            }
        }
    }

    let env_vars = env.and_then(|e| e["variables"].as_array()).map(|arr| {
        let env_id = env.and_then(|e| e["id"].as_str()).unwrap_or("");
        let is_demo = matches!(
            env_id,
            "env_local_sandbox" | "env_staging" | "env_production"
        );
        arr.iter()
            .filter(|v| {
                if !is_demo || collection_vars.is_none() {
                    return true;
                }
                let is_default_sandbox = v["enabled"].as_bool() == Some(true)
                    && v["key"].as_str().map(str::trim) == Some("baseUrl")
                    && v["currentValue"]
                        .as_str()
                        .or_else(|| v["initialValue"].as_str())
                        .unwrap_or("")
                        .trim()
                        .trim_end_matches('/')
                        == "/api/sandbox";
                !is_default_sandbox
            })
            .cloned()
            .collect::<Vec<_>>()
    });

    if collection_profile.is_some() {
        insert_vars(&mut map, env_vars.as_ref());
        insert_vars(&mut map, collection_vars.as_ref());
    } else {
        insert_vars(&mut map, collection_vars.as_ref());
        insert_vars(&mut map, env_vars.as_ref());
    }

    map
}

fn mask_secret_string(value: &str) -> String {
    if value.is_empty() {
        String::new()
    } else {
        "********".into()
    }
}

fn sanitize_request_for_mcp(request: &Value, mask_secrets: bool) -> Value {
    let mut cloned = request.clone();
    if mask_secrets {
        if let Some(auth) = cloned.get_mut("auth").and_then(Value::as_object_mut) {
            for key in ["bearerToken", "apiKeyValue", "basicPassword"] {
                if let Some(val) = auth.get(key).and_then(Value::as_str)
                    && !val.is_empty()
                    && !val.contains("{{")
                {
                    auth.insert(key.into(), Value::String(mask_secret_string(val)));
                }
            }
        }
        if let Some(vars) = cloned
            .get_mut("desktopVariables")
            .and_then(Value::as_array_mut)
        {
            for var in vars {
                if var["isSecret"].as_bool() == Some(true)
                    && let Some(obj) = var.as_object_mut()
                {
                    obj.insert("initialValue".into(), Value::String("********".into()));
                    obj.insert("currentValue".into(), Value::String("********".into()));
                }
            }
        }
    }
    cloned
}

impl Mcp {
    pub fn load(directory: PathBuf, sandbox: Sandbox) -> Result<Arc<Self>, String> {
        let config_path = directory.join("config.json");
        let mut config = read_config(&config_path)?.unwrap_or_default();
        let mut changed = false;
        if config.port == 0 {
            config.port = DEFAULT_PORT;
            changed = true;
        }
        if config.token.trim().is_empty() {
            config.token = generate_token()?;
            changed = true;
        }
        if changed || !config_path.exists() {
            crate::write_json(&config_path, &config)?;
        }
        Ok(Arc::new(Self {
            directory,
            sandbox,
            app: RwLock::new(None),
            workspace: RwLock::new(WorkspaceSnapshot::default()),
            logs: Mutex::new(VecDeque::with_capacity(MAX_LOG_ENTRIES)),
            sessions: Mutex::new(HashMap::new()),
            runtime: Mutex::new(ServerRuntime {
                config,
                ..ServerRuntime::default()
            }),
            seq: AtomicU64::new(1),
        }))
    }

    pub fn attach_app(&self, app: AppHandle) {
        if let Ok(mut guard) = self.app.write() {
            *guard = Some(app);
        }
    }

    pub async fn maybe_auto_start(self: &Arc<Self>) {
        let auto_start = { self.runtime.lock().await.config.auto_start };
        if auto_start && let Err(error) = self.start().await {
            let mut runtime = self.runtime.lock().await;
            runtime.last_error = Some(error);
        }
    }

    pub fn set_workspace(&self, snapshot: WorkspaceSnapshot) {
        if let Ok(mut guard) = self.workspace.write() {
            *guard = snapshot;
        }
    }

    fn emit_event(&self, event: &str, payload: impl Serialize + Clone) {
        if let Ok(guard) = self.app.read()
            && let Some(app) = guard.as_ref()
        {
            let _ = app.emit(event, payload);
        }
    }

    async fn record_log(
        &self,
        transport: &str,
        method: &str,
        tool_name: Option<String>,
        ok: bool,
        duration_ms: u64,
        detail: String,
    ) {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let entry = McpLogEntry {
            id: generate_id("log", seq),
            timestamp_ms: now_ms(),
            transport: transport.to_owned(),
            method: method.to_owned(),
            tool_name,
            ok,
            duration_ms,
            detail,
        };
        {
            let mut logs = self.logs.lock().await;
            if logs.len() >= MAX_LOG_ENTRIES {
                logs.pop_back();
            }
            logs.push_front(entry.clone());
        }
        self.emit_event("mcp://log-added", entry);
    }

    pub async fn status(&self) -> McpStatus {
        let runtime = self.runtime.lock().await;
        let logs = self.logs.lock().await.iter().cloned().collect::<Vec<_>>();
        let active_sessions = self.sessions.lock().await.len();
        let port = runtime.running.as_ref().map(|r| r.port);
        let endpoint_url = port.map(|p| format!("http://127.0.0.1:{p}/mcp"));
        let sse_url = port.map(|p| format!("http://127.0.0.1:{p}/sse"));
        let health_url = port.map(|p| format!("http://127.0.0.1:{p}/health"));
        McpStatus {
            running: runtime.running.is_some(),
            host: "127.0.0.1".into(),
            port,
            preferred_port: runtime.config.port,
            endpoint_url,
            sse_url,
            health_url,
            auto_start: runtime.config.auto_start,
            auto_fallback_port: runtime.config.auto_fallback_port,
            require_auth: runtime.config.require_auth,
            allow_write: runtime.config.allow_write,
            mask_secrets: runtime.config.mask_secrets,
            disabled_tools: effective_disabled_tools(&runtime.config),
            token: runtime.config.token.clone(),
            active_sessions,
            last_error: runtime.last_error.clone(),
            logs,
        }
    }

    async fn bind_listener(preferred_port: u16, allow_fallback: bool) -> Result<TcpListener, String> {
        let primary = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, preferred_port));
        match TcpListener::bind(primary).await {
            Ok(listener) => Ok(listener),
            Err(error)
                if allow_fallback
                    && preferred_port != 0
                    && error.kind() == std::io::ErrorKind::AddrInUse =>
            {
                for offset in 1..=20u16 {
                    if let Some(candidate) = preferred_port.checked_add(offset) {
                        let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, candidate));
                        if let Ok(listener) = TcpListener::bind(addr).await {
                            return Ok(listener);
                        }
                    }
                }
                let ephemeral = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0));
                TcpListener::bind(ephemeral)
                    .await
                    .map_err(|err| format!("Could not bind localhost port: {err}"))
            }
            Err(error) => Err(format!(
                "Could not open 127.0.0.1:{preferred_port}: {error}"
            )),
        }
    }

    pub async fn start(self: &Arc<Self>) -> Result<McpStatus, String> {
        self.start_on_port(None).await
    }

    async fn start_on_port(self: &Arc<Self>, override_port: Option<u16>) -> Result<McpStatus, String> {
        {
            let mut runtime = self.runtime.lock().await;
            if runtime.running.is_some() {
                drop(runtime);
                return Ok(self.status().await);
            }
            let target_port = override_port.unwrap_or(runtime.config.port);
            let allow_fallback = runtime.config.auto_fallback_port;
            let listener = match Self::bind_listener(target_port, allow_fallback).await {
                Ok(listener) => listener,
                Err(error) => {
                    runtime.last_error = Some(error.clone());
                    return Err(error);
                }
            };
            let actual_port = listener
                .local_addr()
                .map_err(|error| error.to_string())?
                .port();
            runtime.generation = runtime.generation.wrapping_add(1);
            let generation = runtime.generation;
            let mcp = self.clone();
            let task = tokio::spawn(async move {
                mcp.serve(listener, actual_port, generation).await;
            });
            runtime.running = Some(RunningServer {
                generation,
                port: actual_port,
                task,
            });
            runtime.last_error = None;
        }
        let status = self.status().await;
        self.emit_event("mcp://status-changed", status.clone());
        self.record_log(
            "system",
            "server/start",
            None,
            true,
            0,
            format!("Listening on http://127.0.0.1:{}/mcp", status.port.unwrap_or(0)),
        )
        .await;
        Ok(status)
    }

    pub async fn stop(&self) -> McpStatus {
        let stopped_port = {
            let mut runtime = self.runtime.lock().await;
            if let Some(running) = runtime.running.take() {
                running.task.abort();
                Some(running.port)
            } else {
                None
            }
        };
        {
            let mut sessions = self.sessions.lock().await;
            sessions.clear();
        }
        let status = self.status().await;
        self.emit_event("mcp://status-changed", status.clone());
        if let Some(port) = stopped_port {
            self.record_log(
                "system",
                "server/stop",
                None,
                true,
                0,
                format!("Closed port 127.0.0.1:{port}"),
            )
            .await;
        }
        status
    }

    pub async fn update_config(
        self: &Arc<Self>,
        patch: McpConfigPatch,
    ) -> Result<McpStatus, String> {
        let mut restart_needed = false;
        let was_running;
        {
            let mut runtime = self.runtime.lock().await;
            was_running = runtime.running.is_some();
            if let Some(port) = patch.port {
                if port < 1024 {
                    return Err("Use a port between 1024 and 65535.".into());
                }
                if runtime.config.port != port {
                    runtime.config.port = port;
                    restart_needed = was_running;
                }
            }
            if let Some(auto_start) = patch.auto_start {
                runtime.config.auto_start = auto_start;
            }
            if let Some(auto_fallback) = patch.auto_fallback_port {
                runtime.config.auto_fallback_port = auto_fallback;
            }
            if let Some(require_auth) = patch.require_auth {
                runtime.config.require_auth = require_auth;
            }
            if let Some(disabled_tools) = patch.disabled_tools {
                let mut normalized = Vec::new();
                for name in disabled_tools {
                    if !normalized.contains(&name) {
                        normalized.push(name);
                    }
                }
                runtime.config.allow_write = WRITE_TOOLS
                    .iter()
                    .any(|tool| !normalized.iter().any(|d| d == *tool));
                runtime.config.disabled_tools = Some(normalized);
            } else if let Some(allow_write) = patch.allow_write {
                let mut current = effective_disabled_tools(&runtime.config);
                if allow_write {
                    current.retain(|t| !WRITE_TOOLS.contains(&t.as_str()));
                } else {
                    for tool in WRITE_TOOLS {
                        if !current.iter().any(|d| d == *tool) {
                            current.push((*tool).to_owned());
                        }
                    }
                }
                runtime.config.allow_write = allow_write;
                runtime.config.disabled_tools = Some(current);
            }
            if let Some(mask_secrets) = patch.mask_secrets {
                runtime.config.mask_secrets = mask_secrets;
            }
            crate::write_json(&self.directory.join("config.json"), &runtime.config)?;
        }
        if restart_needed && was_running {
            self.stop().await;
            return self.start().await;
        }
        let status = self.status().await;
        self.emit_event("mcp://status-changed", status.clone());
        Ok(status)
    }

    pub async fn regenerate_token(&self) -> Result<McpStatus, String> {
        let next_token = generate_token()?;
        {
            let mut runtime = self.runtime.lock().await;
            runtime.config.token = next_token;
            crate::write_json(&self.directory.join("config.json"), &runtime.config)?;
        }
        let status = self.status().await;
        self.emit_event("mcp://status-changed", status.clone());
        self.record_log(
            "system",
            "auth/regenerate",
            None,
            true,
            0,
            "Generated a new Bearer token.".into(),
        )
        .await;
        Ok(status)
    }

    pub async fn clear_logs(&self) -> McpStatus {
        {
            let mut logs = self.logs.lock().await;
            logs.clear();
        }
        let status = self.status().await;
        self.emit_event("mcp://status-changed", status.clone());
        status
    }

    pub async fn self_test(&self) -> Result<McpSelfTestResult, String> {
        let (port, require_auth, token) = {
            let runtime = self.runtime.lock().await;
            let Some(running) = runtime.running.as_ref() else {
                return Err("MCP server is currently stopped. Enable MCP first.".into());
            };
            (
                running.port,
                runtime.config.require_auth,
                runtime.config.token.clone(),
            )
        };
        let endpoint_url = format!("http://127.0.0.1:{port}/mcp");
        let started = Instant::now();
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|e| e.to_string())?;

        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "postdove-self-test", "version": env!("CARGO_PKG_VERSION") }
            }
        });

        let mut req_builder = client.post(&endpoint_url).json(&init_req);
        if require_auth {
            req_builder = req_builder.bearer_auth(&token);
        }
        let init_res = req_builder
            .send()
            .await
            .map_err(|e| format!("Failed connecting to {endpoint_url}: {e}"))?;
        let status_code = init_res.status().as_u16();
        let session_id = init_res
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned);
        let init_body: Value = init_res
            .json()
            .await
            .map_err(|e| format!("Invalid JSON response from MCP server: {e}"))?;

        if status_code != 200 || init_body.get("error").is_some() {
            return Err(format!(
                "MCP initialize returned HTTP {status_code}: {}",
                init_body
            ));
        }

        let tools_req = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        });
        let mut tools_builder = client.post(&endpoint_url).json(&tools_req);
        if require_auth {
            tools_builder = tools_builder.bearer_auth(&token);
        }
        if let Some(sid) = session_id.as_deref() {
            tools_builder = tools_builder.header("Mcp-Session-Id", sid);
        }
        let tools_res = tools_builder.send().await.map_err(|e| e.to_string())?;
        let tools_body: Value = tools_res.json().await.map_err(|e| e.to_string())?;
        let tool_count = tools_body["result"]["tools"]
            .as_array()
            .map_or(0, Vec::len);
        let protocol_version = init_body["result"]["protocolVersion"]
            .as_str()
            .unwrap_or(PROTOCOL_VERSION)
            .to_owned();
        let latency_ms = started.elapsed().as_millis().max(1) as u64;

        Ok(McpSelfTestResult {
            ok: true,
            status_code,
            latency_ms,
            endpoint_url,
            protocol_version,
            tool_count,
            detail: format!("Handshake OK ({tool_count} tools ready in {latency_ms} ms)."),
        })
    }

    async fn serve(self: Arc<Self>, listener: TcpListener, port: u16, generation: u64) {
        let slots = Arc::new(Semaphore::new(64));
        while let Ok((stream, remote)) = listener.accept().await {
            if !remote.ip().is_loopback() {
                continue;
            }
            {
                let runtime = self.runtime.lock().await;
                if runtime
                    .running
                    .as_ref()
                    .is_none_or(|running| running.generation != generation)
                {
                    break;
                }
            }
            let Ok(slot) = slots.clone().try_acquire_owned() else {
                continue;
            };
            let mcp = self.clone();
            tokio::spawn(async move {
                let _slot = slot;
                let _ = mcp.handle_connection(stream, port).await;
            });
        }
    }

    async fn handle_connection(self: Arc<Self>, mut stream: TcpStream, port: u16) -> Result<(), String> {
        let req = match timeout(IO_TIMEOUT, read_http_request(&mut stream)).await {
            Ok(Ok(Some(req))) => req,
            Ok(Ok(None)) => return Ok(()),
            Ok(Err(error)) => {
                let _ = write_http_json(
                    &mut stream,
                    400,
                    "Bad Request",
                    &[],
                    &json!({"error": error}),
                )
                .await;
                return Ok(());
            }
            Err(_) => {
                let _ = write_http_json(
                    &mut stream,
                    408,
                    "Request Timeout",
                    &[],
                    &json!({"error": "Request timed out"}),
                )
                .await;
                return Ok(());
            }
        };

        if let Some(host) = req.headers.get("host")
            && !is_loopback_host(host)
        {
            return write_http_json(
                &mut stream,
                403,
                "Forbidden",
                &[],
                &json!({"error": "Non-localhost Host header rejected."}),
            )
            .await;
        }

        if let Some(origin) = req.headers.get("origin")
            && !is_allowed_origin(origin)
        {
            return write_http_json(
                &mut stream,
                403,
                "Forbidden",
                &[],
                &json!({"error": "Cross-origin browser requests are blocked."}),
            )
            .await;
        }

        if req.method == "OPTIONS" {
            let headers = [
                ("Access-Control-Allow-Origin", "http://localhost"),
                ("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS"),
                (
                    "Access-Control-Allow-Headers",
                    "Authorization, Content-Type, Accept, Mcp-Session-Id",
                ),
            ];
            return write_empty(&mut stream, 204, "No Content", &headers).await;
        }

        let (path, query) = parse_query_params(&req.target);
        let config = { self.runtime.lock().await.config.clone() };

        if req.method == "GET" && path == "/health" {
            return write_http_json(
                &mut stream,
                200,
                "OK",
                &[],
                &json!({
                    "ok": true,
                    "service": "postdove-mcp",
                    "protocol": PROTOCOL_VERSION,
                    "port": port,
                    "requireAuth": config.require_auth,
                    "allowWrite": config.allow_write
                }),
            )
            .await;
        }

        if config.require_auth {
            let auth_ok = req
                .headers
                .get("authorization")
                .and_then(|value| {
                    let mut parts = value.splitn(2, ' ');
                    let scheme = parts.next()?;
                    let secret = parts.next()?;
                    if scheme.eq_ignore_ascii_case("bearer") {
                        Some(token_matches(&config.token, secret.trim()))
                    } else {
                        None
                    }
                })
                .unwrap_or(false);

            if !auth_ok {
                return write_http_json(
                    &mut stream,
                    401,
                    "Unauthorized",
                    &[("WWW-Authenticate", r#"Bearer realm="postdove-mcp""#)],
                    &json!({
                        "jsonrpc": "2.0",
                        "id": Value::Null,
                        "error": {
                            "code": -32001,
                            "message": "Unauthorized: missing or invalid Bearer token."
                        }
                    }),
                )
                .await;
            }
        }

        match (req.method.as_str(), path) {
            ("POST", "/mcp") => self.handle_post_mcp(&mut stream, &req).await,
            ("GET", "/mcp") => {
                let accepts_sse = req
                    .headers
                    .get("accept")
                    .is_some_and(|v| v.to_ascii_lowercase().contains("text/event-stream"));
                if !accepts_sse {
                    return write_http_json(
                        &mut stream,
                        405,
                        "Method Not Allowed",
                        &[("Allow", "POST, DELETE, GET (Accept: text/event-stream)")],
                        &json!({"error": "Use POST /mcp or GET with Accept: text/event-stream"}),
                    )
                    .await;
                }
                self.handle_sse_stream(stream, None).await
            }
            ("DELETE", "/mcp") => {
                if let Some(sid) = req.headers.get("mcp-session-id") {
                    self.sessions.lock().await.remove(sid.trim());
                }
                write_empty(&mut stream, 204, "No Content", &[]).await
            }
            ("GET", "/sse") => {
                let seq = self.seq.fetch_add(1, Ordering::Relaxed);
                let sid = generate_id("sse", seq);
                self.handle_sse_stream(stream, Some(sid)).await
            }
            ("POST", "/message") => {
                let Some(sid) = query.get("sessionId").map(String::as_str) else {
                    return write_http_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        &[],
                        &json!({"error": "Missing sessionId query parameter"}),
                    )
                    .await;
                };
                let body_str = String::from_utf8_lossy(&req.body);
                let (reply, _) = self.handle_rpc_payload(&body_str, "sse", Some(sid)).await;
                let tx_opt = {
                    self.sessions
                        .lock()
                        .await
                        .get(sid)
                        .and_then(|s| s.tx.clone())
                };
                let Some(tx) = tx_opt else {
                    return write_http_json(
                        &mut stream,
                        404,
                        "Not Found",
                        &[],
                        &json!({"error": "Unknown or closed SSE sessionId"}),
                    )
                    .await;
                };
                if let Some(reply_val) = reply {
                    let frame = format!("event: message\ndata: {}\n\n", reply_val);
                    let _ = tx.send(frame);
                }
                write_http_json(&mut stream, 202, "Accepted", &[], &json!({"ok": true})).await
            }
            _ => {
                write_http_json(
                    &mut stream,
                    404,
                    "Not Found",
                    &[],
                    &json!({"error": format!("Route {} {} not found", req.method, path)}),
                )
                .await
            }
        }
    }

    async fn handle_post_mcp(
        &self,
        stream: &mut TcpStream,
        req: &HttpRequest,
    ) -> Result<(), String> {
        let body_str = String::from_utf8_lossy(&req.body);
        let session_header = req.headers.get("mcp-session-id").map(|s| s.trim());
        let (reply, new_session_id) = self
            .handle_rpc_payload(&body_str, "http", session_header)
            .await;

        let mut extra_headers: Vec<(&str, String)> = Vec::new();
        if let Some(sid) = new_session_id {
            extra_headers.push(("Mcp-Session-Id", sid));
        } else if let Some(sid) = session_header {
            extra_headers.push(("Mcp-Session-Id", sid.to_owned()));
        }
        let borrowed: Vec<(&str, &str)> = extra_headers
            .iter()
            .map(|(k, v)| (*k, v.as_str()))
            .collect();

        match reply {
            Some(value) => write_http_json(stream, 200, "OK", &borrowed, &value).await,
            None => write_empty(stream, 202, "Accepted", &borrowed).await,
        }
    }

    async fn handle_sse_stream(
        &self,
        mut stream: TcpStream,
        legacy_session_id: Option<String>,
    ) -> Result<(), String> {
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let sid = legacy_session_id.clone().unwrap_or_else(|| {
            let seq = self.seq.fetch_add(1, Ordering::Relaxed);
            generate_id("stream", seq)
        });
        {
            let mut sessions = self.sessions.lock().await;
            sessions.insert(
                sid.clone(),
                SessionState {
                    tx: Some(tx),
                    initialized: false,
                },
            );
        }

        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\nX-Accel-Buffering: no\r\nMcp-Session-Id: {sid}\r\n\r\n"
        );
        if stream.write_all(head.as_bytes()).await.is_err() {
            self.sessions.lock().await.remove(&sid);
            return Ok(());
        }

        if legacy_session_id.is_some() {
            let endpoint_event = format!("event: endpoint\ndata: /message?sessionId={sid}\n\n");
            if stream.write_all(endpoint_event.as_bytes()).await.is_err() {
                self.sessions.lock().await.remove(&sid);
                return Ok(());
            }
        }
        let _ = stream.flush().await;

        let mut keepalive = tokio::time::interval(Duration::from_secs(20));
        keepalive.tick().await;
        loop {
            tokio::select! {
                msg = rx.recv() => {
                    let Some(frame) = msg else { break; };
                    if stream.write_all(frame.as_bytes()).await.is_err() {
                        break;
                    }
                    let _ = stream.flush().await;
                }
                _ = keepalive.tick() => {
                    if stream.write_all(b": keepalive\n\n").await.is_err() {
                        break;
                    }
                    let _ = stream.flush().await;
                }
            }
        }

        self.sessions.lock().await.remove(&sid);
        Ok(())
    }

    async fn handle_rpc_payload(
        &self,
        raw: &str,
        transport: &str,
        session_id: Option<&str>,
    ) -> (Option<Value>, Option<String>) {
        let parsed: Value = match serde_json::from_str(raw) {
            Ok(v) => v,
            Err(_) => {
                return (Some(rpc_error(Value::Null, -32700, "Parse error")), None);
            }
        };

        if let Some(batch) = parsed.as_array() {
            if batch.is_empty() {
                return (
                    Some(rpc_error(Value::Null, -32600, "Invalid empty batch")),
                    None,
                );
            }
            let mut replies = Vec::new();
            let mut created_session = None;
            for item in batch {
                let (reply, sid) = self.handle_rpc_single(item, transport, session_id).await;
                if created_session.is_none() {
                    created_session = sid;
                }
                if let Some(r) = reply {
                    replies.push(r);
                }
            }
            if replies.is_empty() {
                return (None, created_session);
            }
            return (Some(Value::Array(replies)), created_session);
        }

        self.handle_rpc_single(&parsed, transport, session_id).await
    }

    async fn handle_rpc_single(
        &self,
        message: &Value,
        transport: &str,
        session_id: Option<&str>,
    ) -> (Option<Value>, Option<String>) {
        let id = message
            .get("id")
            .filter(|id| id.is_string() || id.is_i64() || id.is_u64() || id.is_null())
            .cloned();
        let method = message.get("method").and_then(Value::as_str);
        if message["jsonrpc"] != "2.0" || method.is_none() {
            return (
                Some(rpc_error(
                    id.unwrap_or(Value::Null),
                    -32600,
                    "Invalid JSON-RPC 2.0 request",
                )),
                None,
            );
        }
        let method = method.unwrap();
        let Some(id) = id.filter(|v| !v.is_null()) else {
            if method == "notifications/initialized"
                && let Some(sid) = session_id
                && let Some(session) = self.sessions.lock().await.get_mut(sid)
            {
                session.initialized = true;
            }
            return (None, None);
        };

        let started = Instant::now();
        let params = message.get("params").unwrap_or(&Value::Null);
        let mut created_session = None;

        let result: Result<Value, (i32, String)> = match method {
            "initialize" => {
                let sid = session_id.map(ToOwned::to_owned).unwrap_or_else(|| {
                    let seq = self.seq.fetch_add(1, Ordering::Relaxed);
                    generate_id("mcp", seq)
                });
                {
                    let mut sessions = self.sessions.lock().await;
                    sessions
                        .entry(sid.clone())
                        .and_modify(|s| s.initialized = true)
                        .or_insert(SessionState {
                            tx: None,
                            initialized: true,
                        });
                }
                created_session = Some(sid);
                Ok(json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {
                        "tools": { "listChanged": true },
                        "resources": { "listChanged": false }
                    },
                    "serverInfo": {
                        "name": "postdove-desktop",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": "Connected to PostDove Desktop. Use list_collections, list_requests, list_environments, send_saved_request, or send_http_request."
                }))
            }
            "ping" => Ok(json!({})),
            "tools/list" => {
                let disabled = {
                    let rt = self.runtime.lock().await;
                    effective_disabled_tools(&rt.config)
                };
                Ok(json!({ "tools": tool_definitions(&disabled) }))
            }
            "tools/call" => {
                let Some(tool_name) = params.get("name").and_then(Value::as_str) else {
                    return (
                        Some(rpc_error(id, -32602, "Missing tool name")),
                        created_session,
                    );
                };
                let args = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let res = self.call_tool(tool_name, args).await;
                let ok = res["isError"].as_bool() != Some(true);
                let elapsed = started.elapsed().as_millis() as u64;
                let detail = res["content"]
                    .as_array()
                    .and_then(|arr| arr.first())
                    .and_then(|c| c["text"].as_str())
                    .map(|t| {
                        let preview = t.chars().take(120).collect::<String>();
                        if t.chars().count() > 120 {
                            format!("{preview}...")
                        } else {
                            preview
                        }
                    })
                    .unwrap_or_else(|| "OK".into());
                self.record_log(
                    transport,
                    "tools/call",
                    Some(tool_name.to_owned()),
                    ok,
                    elapsed,
                    detail,
                )
                .await;
                return (
                    Some(json!({ "jsonrpc": "2.0", "id": id, "result": res })),
                    created_session,
                );
            }
            "resources/list" => Ok(json!({
                "resources": [
                    {
                        "uri": "postdove://workspace/summary",
                        "name": "PostDove Workspace Summary",
                        "description": "Collections, request count, and active environment in PostDove.",
                        "mimeType": "application/json"
                    },
                    {
                        "uri": "postdove://environments",
                        "name": "PostDove Environments",
                        "description": "Configured environments and variables (with secrets masked when enabled).",
                        "mimeType": "application/json"
                    }
                ]
            })),
            "resources/read" => {
                let uri = params.get("uri").and_then(Value::as_str).unwrap_or("");
                self.read_resource(uri).await
            }
            _ => Err((-32601, format!("Method not found: {method}"))),
        };

        let elapsed = started.elapsed().as_millis() as u64;
        match result {
            Ok(val) => {
                if method == "initialize" {
                    self.record_log(
                        transport,
                        method,
                        None,
                        true,
                        elapsed,
                        "Client initialized MCP session.".into(),
                    )
                    .await;
                }
                (
                    Some(json!({ "jsonrpc": "2.0", "id": id, "result": val })),
                    created_session,
                )
            }
            Err((code, msg)) => {
                self.record_log(transport, method, None, false, elapsed, msg.clone())
                    .await;
                (Some(rpc_error(id, code, &msg)), created_session)
            }
        }
    }

    async fn read_resource(&self, uri: &str) -> Result<Value, (i32, String)> {
        let mask_secrets = self.runtime.lock().await.config.mask_secrets;
        let workspace = self
            .workspace
            .read()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_owned()))?
            .clone();

        match uri {
            "postdove://workspace/summary" => {
                let text = serde_json::to_string_pretty(&json!({
                    "activeEnvId": workspace.active_env_id,
                    "activeRequestId": workspace.active_request_id,
                    "folderCount": workspace.folders.len(),
                    "requestCount": workspace.requests.len(),
                    "environmentCount": workspace.environments.len(),
                    "folders": workspace.folders.iter().map(|f| json!({
                        "id": f["id"],
                        "name": f["name"],
                        "parentId": f["desktopParent"]
                    })).collect::<Vec<_>>()
                }))
                .unwrap_or_default();
                Ok(json!({
                    "contents": [{ "uri": uri, "mimeType": "application/json", "text": text }]
                }))
            }
            "postdove://environments" => {
                let envs = build_environment_list(&workspace, true, mask_secrets);
                let text = serde_json::to_string_pretty(&envs).unwrap_or_default();
                Ok(json!({
                    "contents": [{ "uri": uri, "mimeType": "application/json", "text": text }]
                }))
            }
            _ => Err((-32602, format!("Unknown resource URI: {uri}"))),
        }
    }

    async fn call_tool(&self, name: &str, args: Value) -> Value {
        let (enabled, mask_secrets) = {
            let rt = self.runtime.lock().await;
            (is_tool_enabled(&rt.config, name), rt.config.mask_secrets)
        };
        let all_defs = tool_definitions(&[]);
        let known_tool = all_defs.iter().any(|t| t["name"].as_str() == Some(name));
        if !known_tool {
            return tool_error(format!("Unknown tool: {name}"));
        }
        if !enabled {
            return tool_error(format!(
                "Tool '{name}' is disabled in PostDove MCP settings."
            ));
        }

        match name {
            "list_collections" => {
                let parent_filter = args.get("parentId").and_then(Value::as_str);
                let workspace = match self.workspace.read() {
                    Ok(g) => g.clone(),
                    Err(_) => return tool_error("Workspace unavailable".into()),
                };
                let mut counts: HashMap<String, usize> = HashMap::new();
                for req in &workspace.requests {
                    if let Some(fid) = req["folderId"].as_str() {
                        *counts.entry(fid.to_owned()).or_insert(0) += 1;
                    }
                }
                let collections: Vec<Value> = workspace
                    .folders
                    .iter()
                    .filter(|folder| match parent_filter {
                        Some(pid) => folder["desktopParent"].as_str() == Some(pid),
                        None => true,
                    })
                    .map(|folder| {
                        let id = folder["id"].as_str().unwrap_or("");
                        json!({
                            "id": folder["id"],
                            "name": folder["name"],
                            "description": folder["description"],
                            "parentId": folder["desktopParent"],
                            "requestCount": counts.get(id).copied().unwrap_or(0)
                        })
                    })
                    .collect();
                tool_ok(json!({
                    "activeEnvId": workspace.active_env_id,
                    "activeRequestId": workspace.active_request_id,
                    "collections": collections
                }))
            }
            "list_requests" => {
                let folder_filter = args.get("folderId").and_then(Value::as_str);
                let method_filter = args
                    .get("method")
                    .and_then(Value::as_str)
                    .map(str::to_ascii_uppercase);
                let query = args
                    .get("query")
                    .and_then(Value::as_str)
                    .map(str::to_ascii_lowercase);
                let workspace = match self.workspace.read() {
                    Ok(g) => g.clone(),
                    Err(_) => return tool_error("Workspace unavailable".into()),
                };
                let items: Vec<Value> = workspace
                    .requests
                    .iter()
                    .filter(|req| {
                        if let Some(fid) = folder_filter
                            && req["folderId"].as_str() != Some(fid)
                        {
                            return false;
                        }
                        if let Some(ref method) = method_filter
                            && req["method"].as_str().map(str::to_ascii_uppercase).as_deref()
                                != Some(method.as_str())
                        {
                            return false;
                        }
                        if let Some(ref q) = query
                            && !q.is_empty()
                        {
                            let hay_name = req["name"].as_str().unwrap_or("").to_ascii_lowercase();
                            let hay_url = req["url"].as_str().unwrap_or("").to_ascii_lowercase();
                            if !hay_name.contains(q) && !hay_url.contains(q) {
                                return false;
                            }
                        }
                        true
                    })
                    .map(|req| {
                        json!({
                            "id": req["id"],
                            "name": req["name"],
                            "method": req["method"],
                            "url": req["url"],
                            "folderId": req["folderId"],
                            "bodyMode": req["bodyMode"]
                        })
                    })
                    .collect();
                tool_ok(json!({
                    "count": items.len(),
                    "requests": items
                }))
            }
            "get_request" => {
                let Some(req_id) = args.get("requestId").and_then(Value::as_str) else {
                    return tool_error("Missing required argument: requestId".into());
                };
                let workspace = match self.workspace.read() {
                    Ok(g) => g.clone(),
                    Err(_) => return tool_error("Workspace unavailable".into()),
                };
                let Some(req) = workspace
                    .requests
                    .iter()
                    .find(|r| r["id"].as_str() == Some(req_id))
                else {
                    return tool_error(format!("Request '{req_id}' not found."));
                };
                tool_ok(sanitize_request_for_mcp(req, mask_secrets))
            }
            "list_environments" => {
                let include_values = args
                    .get("includeValues")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let workspace = match self.workspace.read() {
                    Ok(g) => g.clone(),
                    Err(_) => return tool_error("Workspace unavailable".into()),
                };
                tool_ok(json!({
                    "activeEnvId": workspace.active_env_id,
                    "environments": build_environment_list(&workspace, include_values, mask_secrets)
                }))
            }
            "list_scenarios" => {
                let folder_filter = args.get("folderId").and_then(Value::as_str);
                let workspace = match self.workspace.read() {
                    Ok(g) => g.clone(),
                    Err(_) => return tool_error("Workspace unavailable".into()),
                };
                let items: Vec<Value> = workspace
                    .test_scenarios
                    .iter()
                    .filter(|scn| match folder_filter {
                        Some(fid) => scn["folderId"].as_str() == Some(fid),
                        None => true,
                    })
                    .cloned()
                    .collect();
                tool_ok(json!({
                    "count": items.len(),
                    "scenarios": items
                }))
            }
            "list_test_cases" => {
                let section_filter = args.get("sectionId").and_then(Value::as_str);
                let workspace = match self.workspace.read() {
                    Ok(g) => g.clone(),
                    Err(_) => return tool_error("Workspace unavailable".into()),
                };
                let items: Vec<Value> = workspace
                    .test_cases
                    .iter()
                    .filter(|tc| match section_filter {
                        Some(sid) => tc["sectionId"].as_str() == Some(sid),
                        None => true,
                    })
                    .cloned()
                    .collect();
                tool_ok(json!({
                    "count": items.len(),
                    "testCases": items
                }))
            }
            "send_saved_request" => self.tool_send_saved_request(args).await,
            "send_http_request" => self.tool_send_http_request(args).await,
            "create_collection" => self.tool_create_collection(args),
            "rename_collection" => self.tool_rename_collection(args),
            "move_collection" => self.tool_move_collection(args),
            "duplicate_collection" => self.tool_duplicate_collection(args),
            "delete_collection" => self.tool_delete_collection(args),
            "create_request" => self.tool_create_request(args),
            "update_request" => self.tool_update_request(args),
            "duplicate_request" => self.tool_duplicate_request(args),
            "delete_request" => self.tool_delete_request(args),
            "create_environment" => self.tool_create_environment(args),
            "update_environment" => self.tool_update_environment(args),
            "duplicate_environment" => self.tool_duplicate_environment(args),
            "delete_environment" => self.tool_delete_environment(args),
            "set_environment_variable" => self.tool_set_environment_variable(args),
            "delete_environment_variable" => self.tool_delete_environment_variable(args),
            "create_scenario" => self.tool_create_scenario(args),
            "update_scenario" => self.tool_update_scenario(args),
            "delete_scenario" => self.tool_delete_scenario(args),
            "attach_scenario_image" => self.tool_attach_scenario_image(args),
            "delete_scenario_image" => self.tool_delete_scenario_image(args),
            "attach_scenario_attachment" => self.tool_attach_scenario_attachment(args),
            "delete_scenario_attachment" => self.tool_delete_scenario_attachment(args),
            "create_test_case" => self.tool_create_test_case(args),
            "update_test_case" => self.tool_update_test_case(args),
            "delete_test_case" => self.tool_delete_test_case(args),
            _ => tool_error(format!("Unknown tool: {name}")),
        }
    }

    async fn tool_send_http_request(&self, args: Value) -> Value {
        let Some(url) = args
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|u| !u.is_empty())
        else {
            return tool_error("Missing required argument: url".into());
        };
        let method = args
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("GET")
            .trim()
            .to_ascii_uppercase();
        let body = args
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let bearer = args
            .get("bearer")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();

        let mut headers = BTreeMap::new();
        if let Some(obj) = args.get("headers").and_then(Value::as_object) {
            for (k, v) in obj {
                if let Some(vs) = v.as_str() {
                    headers.insert(k.clone(), vs.to_owned());
                }
            }
        } else if let Some(raw_headers) = args.get("headers").and_then(Value::as_str) {
            for line in raw_headers.lines() {
                if let Some((k, v)) = line.split_once(':') {
                    headers.insert(k.trim().to_owned(), v.trim().to_owned());
                }
            }
        }
        if !bearer.is_empty() && !headers.keys().any(|k| k.eq_ignore_ascii_case("authorization")) {
            headers.insert("Authorization".into(), format!("Bearer {bearer}"));
        }

        let studio_req = StudioRequest {
            method: method.clone(),
            url: url.to_owned(),
            headers,
            body,
            multipart: None,
            binary_file: None,
        };
        match self.sandbox.execute(studio_req).await {
            Ok(resp) => {
                self.emit_history_event("MCP Ad-hoc", None, &method, url, &resp);
                format_studio_response(&resp)
            }
            Err(error) => tool_error(error),
        }
    }

    async fn tool_send_saved_request(&self, args: Value) -> Value {
        let Some(req_id) = args.get("requestId").and_then(Value::as_str) else {
            return tool_error("Missing required argument: requestId".into());
        };
        let env_override = args.get("environmentId").and_then(Value::as_str);
        let overrides = args.get("overrides");

        let workspace = match self.workspace.read() {
            Ok(g) => g.clone(),
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let Some(saved) = workspace
            .requests
            .iter()
            .find(|r| r["id"].as_str() == Some(req_id))
            .cloned()
        else {
            return tool_error(format!("Request '{req_id}' not found in current workspace."));
        };

        let vars = effective_vars_for_request(&workspace, &saved, env_override);
        let method = overrides
            .and_then(|o| o.get("method"))
            .and_then(Value::as_str)
            .or_else(|| saved["method"].as_str())
            .unwrap_or("GET")
            .trim()
            .to_ascii_uppercase();

        let raw_url = overrides
            .and_then(|o| o.get("url"))
            .and_then(Value::as_str)
            .or_else(|| saved["url"].as_str())
            .unwrap_or("")
            .trim();
        let interpolated_url = interpolate(raw_url, &vars);
        if interpolated_url.is_empty() {
            return tool_error(format!("Saved request '{req_id}' has an empty URL."));
        }

        let mut query_pairs: Vec<(String, String)> = Vec::new();
        if let Some(params) = saved["params"].as_array() {
            for p in params {
                if p["enabled"].as_bool() == Some(true)
                    && let Some(key) = p["key"].as_str().map(str::trim).filter(|k| !k.is_empty())
                {
                    let k = interpolate(key, &vars);
                    let v = interpolate(p["value"].as_str().unwrap_or(""), &vars);
                    query_pairs.push((k, v));
                }
            }
        }
        if let Some(extra_q) = overrides
            .and_then(|o| o.get("queryParams"))
            .and_then(Value::as_object)
        {
            for (k, v) in extra_q {
                if let Some(vs) = v.as_str() {
                    query_pairs.push((k.clone(), interpolate(vs, &vars)));
                }
            }
        }

        let mut headers = BTreeMap::new();
        if let Some(saved_headers) = saved["headers"].as_array() {
            for h in saved_headers {
                if h["enabled"].as_bool() == Some(true)
                    && let Some(key) = h["key"].as_str().map(str::trim).filter(|k| !k.is_empty())
                {
                    headers.insert(
                        interpolate(key, &vars),
                        interpolate(h["value"].as_str().unwrap_or(""), &vars),
                    );
                }
            }
        }

        if let Some(auth) = saved.get("auth") {
            match auth["type"].as_str().unwrap_or("none") {
                "bearer" => {
                    let token = interpolate(auth["bearerToken"].as_str().unwrap_or("").trim(), &vars);
                    if !token.is_empty() {
                        headers.insert("Authorization".into(), format!("Bearer {token}"));
                    }
                }
                "apikey" => {
                    let key_name = interpolate(auth["apiKeyName"].as_str().unwrap_or("").trim(), &vars);
                    let key_val = interpolate(auth["apiKeyValue"].as_str().unwrap_or(""), &vars);
                    if !key_name.is_empty() {
                        if auth["apiKeyIn"].as_str() == Some("query") {
                            query_pairs.push((key_name, key_val));
                        } else {
                            headers.insert(key_name, key_val);
                        }
                    }
                }
                "basic" => {
                    let user = interpolate(auth["basicUsername"].as_str().unwrap_or(""), &vars);
                    let pass = interpolate(auth["basicPassword"].as_str().unwrap_or(""), &vars);
                    if !user.is_empty() || !pass.is_empty() {
                        let encoded = STANDARD.encode(format!("{user}:{pass}").as_bytes());
                        headers.insert("Authorization".into(), format!("Basic {encoded}"));
                    }
                }
                _ => {}
            }
        }

        if let Some(extra_h) = overrides
            .and_then(|o| o.get("headers"))
            .and_then(Value::as_object)
        {
            for (k, v) in extra_h {
                if let Some(vs) = v.as_str() {
                    headers.insert(k.clone(), interpolate(vs, &vars));
                }
            }
        }

        let base_no_query = interpolated_url
            .split('?')
            .next()
            .unwrap_or(&interpolated_url);
        let final_url = if query_pairs.is_empty() {
            interpolated_url.clone()
        } else {
            let qs = query_pairs
                .iter()
                .map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v)))
                .collect::<Vec<_>>()
                .join("&");
            format!("{base_no_query}?{qs}")
        };

        let body_mode = saved["bodyMode"].as_str().unwrap_or("none");
        let mut body = String::new();
        let mut multipart = None;
        let mut binary_file = None;

        if let Some(body_override) = overrides.and_then(|o| o.get("body")).and_then(Value::as_str) {
            body = interpolate(body_override, &vars);
        } else {
            match body_mode {
                "json" | "xml" | "raw" => {
                    body = interpolate(saved["bodyContent"].as_str().unwrap_or(""), &vars);
                    if !headers.keys().any(|k| k.eq_ignore_ascii_case("content-type")) {
                        let ct = match body_mode {
                            "json" => "application/json",
                            "xml" => "application/xml",
                            _ => "text/plain",
                        };
                        headers.insert("Content-Type".into(), ct.into());
                    }
                }
                "form" => {
                    if let Some(rows) = saved["formBody"].as_array() {
                        body = rows
                            .iter()
                            .filter(|r| {
                                r["enabled"].as_bool() == Some(true)
                                    && !r["key"].as_str().unwrap_or("").trim().is_empty()
                            })
                            .map(|r| {
                                let k = interpolate(r["key"].as_str().unwrap_or("").trim(), &vars);
                                let v = interpolate(r["value"].as_str().unwrap_or(""), &vars);
                                format!("{}={}", percent_encode(&k), percent_encode(&v))
                            })
                            .collect::<Vec<_>>()
                            .join("&");
                    }
                    if !headers.keys().any(|k| k.eq_ignore_ascii_case("content-type")) {
                        headers.insert(
                            "Content-Type".into(),
                            "application/x-www-form-urlencoded".into(),
                        );
                    }
                }
                "multipart" => {
                    if let Some(rows) = saved["multipartBody"].as_array() {
                        multipart = Some(
                            rows.iter()
                                .filter(|r| {
                                    r["enabled"].as_bool() == Some(true)
                                        && !r["key"].as_str().unwrap_or("").trim().is_empty()
                                })
                                .map(|r| MultipartField {
                                    key: interpolate(r["key"].as_str().unwrap_or("").trim(), &vars),
                                    field_type: r["type"].as_str().unwrap_or("text").to_owned(),
                                    value: interpolate(r["value"].as_str().unwrap_or(""), &vars),
                                    content_type: r["contentType"]
                                        .as_str()
                                        .unwrap_or("")
                                        .to_owned(),
                                })
                                .collect(),
                        );
                    }
                }
                "binary" => {
                    if let Some(path) = saved["binaryFilePath"]
                        .as_str()
                        .map(str::trim)
                        .filter(|p| !p.is_empty())
                    {
                        binary_file = Some(interpolate(path, &vars));
                    }
                }
                _ => {}
            }
        }

        let req_name = saved["name"].as_str().unwrap_or("Saved Request").to_owned();
        let studio_req = StudioRequest {
            method: method.clone(),
            url: final_url.clone(),
            headers,
            body,
            multipart,
            binary_file,
        };
        match self.sandbox.execute(studio_req).await {
            Ok(resp) => {
                self.emit_history_event(&req_name, Some(req_id), &method, &final_url, &resp);
                format_studio_response(&resp)
            }
            Err(error) => tool_error(error),
        }
    }

    fn emit_history_event(
        &self,
        request_name: &str,
        request_id: Option<&str>,
        method: &str,
        resolved_url: &str,
        resp: &StudioResponse,
    ) {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let (body_preview, _) = truncate_text(&resp.body, 128 * 1024);
        let payload = json!({
            "id": generate_id("hist", seq),
            "requestId": request_id.unwrap_or("mcp"),
            "requestName": format!("[MCP] {request_name}"),
            "method": method,
            "resolvedUrl": resolved_url,
            "timestamp": now_ms(),
            "response": {
                "status": resp.status,
                "statusText": resp.status_text,
                "headers": resp.headers,
                "cookies": [],
                "rawCookies": resp.cookies,
                "body": body_preview,
                "sizeBytes": resp.size_bytes,
                "durationMs": resp.duration_ms,
                "finalUrl": resp.final_url,
                "timestamp": iso_from_ms(now_ms()),
                "assertionResults": []
            }
        });
        self.emit_event("mcp://history-recorded", payload);
    }

    fn tool_create_collection(&self, args: Value) -> Value {
        const MAX_FOLDER_DEPTH: usize = 32;

        let Some(name) = args
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
        else {
            return tool_error("Missing required argument: name".into());
        };
        let description = args
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let parent_id = args
            .get("parentId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty());

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };

        if let Some(pid) = parent_id {
            if name.contains('/') {
                return tool_error("Folder names cannot contain '/'.".into());
            }
            if !guard.folders.iter().any(|f| f["id"].as_str() == Some(pid)) {
                return tool_error(format!("Parent folder '{pid}' not found."));
            }
            if guard.folders.iter().any(|f| {
                f["desktopParent"].as_str() == Some(pid) && f["name"].as_str() == Some(name)
            }) {
                return tool_error("This folder already has a subfolder with that name.".into());
            }
            let mut seen = HashSet::new();
            seen.insert(pid.to_owned());
            let mut ancestor_count = 0usize;
            let mut cur = guard
                .folders
                .iter()
                .find(|f| f["id"].as_str() == Some(pid))
                .and_then(|f| f["desktopParent"].as_str().map(ToOwned::to_owned));
            while let Some(next_id) = cur {
                if !seen.insert(next_id.clone()) {
                    break;
                }
                let Some(parent_folder) =
                    guard.folders.iter().find(|f| f["id"].as_str() == Some(next_id.as_str()))
                else {
                    break;
                };
                ancestor_count += 1;
                if ancestor_count >= MAX_FOLDER_DEPTH {
                    return tool_error("The maximum folder depth is 32.".into());
                }
                cur = parent_folder["desktopParent"]
                    .as_str()
                    .map(ToOwned::to_owned);
            }
        }

        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let new_id = generate_id(if parent_id.is_some() { "folder" } else { "col" }, seq);
        let folder_obj = if let Some(pid) = parent_id {
            json!({
                "id": new_id,
                "name": name,
                "description": description,
                "desktopParent": pid
            })
        } else {
            json!({
                "id": new_id,
                "name": name,
                "description": description,
                "collectionProfiles": {
                    "active": "Local",
                    "Local": [],
                    "Production": []
                }
            })
        };

        guard.folders.push(folder_obj.clone());
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "create_collection", "folder": folder_obj }),
        );
        tool_ok(json!({ "created": true, "collection": folder_obj }))
    }

    fn tool_rename_collection(&self, args: Value) -> Value {
        let Some(folder_id) = args
            .get("folderId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: folderId".into());
        };
        let Some(new_name) = args
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
        else {
            return tool_error("Missing required argument: name".into());
        };
        let new_description = args.get("description").and_then(Value::as_str).map(str::trim);

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };

        let Some(target_idx) = guard
            .folders
            .iter()
            .position(|f| f["id"].as_str() == Some(folder_id))
        else {
            return tool_error(format!("Collection or folder '{folder_id}' not found."));
        };

        let parent_id = guard.folders[target_idx]["desktopParent"]
            .as_str()
            .map(ToOwned::to_owned);
        if let Some(pid) = parent_id.as_deref() {
            if new_name.contains('/') {
                return tool_error("Folder names cannot contain '/'.".into());
            }
            if guard.folders.iter().any(|f| {
                f["id"].as_str() != Some(folder_id)
                    && f["desktopParent"].as_str() == Some(pid)
                    && f["name"].as_str() == Some(new_name)
            }) {
                return tool_error("This folder already has a subfolder with that name.".into());
            }
        }

        let updated_obj = if let Some(obj) = guard.folders[target_idx].as_object_mut() {
            obj.insert("name".into(), Value::String(new_name.to_owned()));
            if let Some(desc) = new_description {
                obj.insert("description".into(), Value::String(desc.to_owned()));
            }
            Value::Object(obj.clone())
        } else {
            return tool_error("Invalid collection entry.".into());
        };
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "rename_collection", "folder": updated_obj }),
        );
        tool_ok(json!({ "updated": true, "collection": updated_obj }))
    }

    fn tool_move_collection(&self, args: Value) -> Value {
        let Some(folder_id) = args
            .get("folderId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: folderId".into());
        };
        let new_parent = args
            .get("parentId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned);

        if new_parent.as_deref() == Some(folder_id) {
            return tool_error("A folder cannot be moved inside itself.".into());
        }

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };

        let Some(target_idx) = guard
            .folders
            .iter()
            .position(|f| f["id"].as_str() == Some(folder_id))
        else {
            return tool_error(format!("Collection or folder '{folder_id}' not found."));
        };

        if let Some(pid) = new_parent.as_deref() {
            if !guard.folders.iter().any(|f| f["id"].as_str() == Some(pid)) {
                return tool_error(format!("Target parent folder '{pid}' not found."));
            }
            // Prevent moving into a descendant (cycle check).
            let mut cursor = Some(pid.to_owned());
            let mut seen = HashSet::new();
            while let Some(cur) = cursor {
                if cur == folder_id {
                    return tool_error("Cannot move a folder into its own descendant.".into());
                }
                if !seen.insert(cur.clone()) {
                    break;
                }
                cursor = guard
                    .folders
                    .iter()
                    .find(|f| f["id"].as_str() == Some(cur.as_str()))
                    .and_then(|f| f["desktopParent"].as_str().map(ToOwned::to_owned));
            }
            let target_name = guard.folders[target_idx]["name"].as_str().unwrap_or("");
            if target_name.contains('/') {
                return tool_error("Folder names inside a parent cannot contain '/'.".into());
            }
            if guard.folders.iter().any(|f| {
                f["id"].as_str() != Some(folder_id)
                    && f["desktopParent"].as_str() == Some(pid)
                    && f["name"].as_str() == Some(target_name)
            }) {
                return tool_error("Destination folder already has a subfolder with that name.".into());
            }
        }

        let updated_obj = if let Some(obj) = guard.folders[target_idx].as_object_mut() {
            if let Some(pid) = new_parent {
                obj.insert("desktopParent".into(), Value::String(pid));
            } else {
                obj.remove("desktopParent");
            }
            Value::Object(obj.clone())
        } else {
            return tool_error("Invalid collection entry.".into());
        };
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "move_collection", "folder": updated_obj }),
        );
        tool_ok(json!({ "moved": true, "collection": updated_obj }))
    }

    fn tool_duplicate_collection(&self, args: Value) -> Value {
        let Some(folder_id) = args
            .get("folderId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: folderId".into());
        };
        let custom_name = args
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(ToOwned::to_owned);

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };

        let Some(source) = guard
            .folders
            .iter()
            .find(|f| f["id"].as_str() == Some(folder_id))
            .cloned()
        else {
            return tool_error(format!("Collection or folder '{folder_id}' not found."));
        };

        // Collect source and all descendant folders in BFS order (parent before child).
        let mut ordered_subtree: Vec<Value> = vec![source.clone()];
        let mut subtree_ids: HashSet<String> = HashSet::from([folder_id.to_owned()]);
        let mut cursor = 0;
        while cursor < ordered_subtree.len() {
            let parent_id = ordered_subtree[cursor]["id"]
                .as_str()
                .unwrap_or("")
                .to_owned();
            cursor += 1;
            let children: Vec<Value> = guard
                .folders
                .iter()
                .filter(|f| f["desktopParent"].as_str() == Some(parent_id.as_str()))
                .cloned()
                .collect();
            for child in children {
                if let Some(cid) = child["id"].as_str() {
                    if subtree_ids.insert(cid.to_owned()) {
                        ordered_subtree.push(child);
                    }
                }
            }
        }

        let mut id_map: HashMap<String, String> = HashMap::new();
        for f in &ordered_subtree {
            if let Some(old_id) = f["id"].as_str() {
                let seq = self.seq.fetch_add(1, Ordering::Relaxed);
                id_map.insert(old_id.to_owned(), generate_id("col", seq));
            }
        }

        let source_parent = source["desktopParent"].as_str().map(ToOwned::to_owned);
        let sibling_names: HashSet<String> = guard
            .folders
            .iter()
            .filter(|f| f["desktopParent"].as_str() == source_parent.as_deref())
            .filter_map(|f| f["name"].as_str().map(ToOwned::to_owned))
            .collect();
        let source_name = source["name"].as_str().unwrap_or("Collection");
        let root_copy_name = custom_name.unwrap_or_else(|| {
            let candidate = format!("{source_name} (Copy)");
            if !sibling_names.contains(&candidate) {
                candidate
            } else {
                let mut idx = 2usize;
                loop {
                    let next = format!("{source_name} (Copy {idx})");
                    if !sibling_names.contains(&next) {
                        break next;
                    }
                    idx += 1;
                }
            }
        });

        let mut cloned_folders: Vec<Value> = Vec::with_capacity(ordered_subtree.len());
        for (i, folder) in ordered_subtree.into_iter().enumerate() {
            let old_id = folder["id"].as_str().unwrap_or("").to_owned();
            let Some(new_id) = id_map.get(&old_id).cloned() else {
                continue;
            };
            let mut copy = folder;
            if let Some(obj) = copy.as_object_mut() {
                obj.insert("id".into(), Value::String(new_id));
                obj.remove("lanShared");
                if i == 0 {
                    obj.insert("name".into(), Value::String(root_copy_name.clone()));
                } else if let Some(old_parent) = obj
                    .get("desktopParent")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
                {
                    if let Some(new_parent) = id_map.get(&old_parent) {
                        obj.insert("desktopParent".into(), Value::String(new_parent.clone()));
                    }
                }
            }
            cloned_folders.push(copy);
        }

        let mut cloned_requests: Vec<Value> = Vec::new();
        for req in &guard.requests {
            let old_fid = req["folderId"].as_str().unwrap_or("");
            if let Some(new_fid) = id_map.get(old_fid) {
                let mut copy = req.clone();
                let seq = self.seq.fetch_add(1, Ordering::Relaxed);
                if let Some(obj) = copy.as_object_mut() {
                    obj.insert("id".into(), Value::String(generate_id("req", seq)));
                    obj.insert("folderId".into(), Value::String(new_fid.clone()));
                }
                cloned_requests.push(copy);
            }
        }

        let mut cloned_scenarios: Vec<Value> = Vec::new();
        for scn in &guard.test_scenarios {
            let old_fid = scn["folderId"].as_str().unwrap_or("");
            if let Some(new_fid) = id_map.get(old_fid) {
                let mut copy = scn.clone();
                let seq = self.seq.fetch_add(1, Ordering::Relaxed);
                if let Some(obj) = copy.as_object_mut() {
                    obj.insert("id".into(), Value::String(generate_id("scn", seq)));
                    obj.insert("folderId".into(), Value::String(new_fid.clone()));
                }
                cloned_scenarios.push(copy);
            }
        }

        guard.folders.extend(cloned_folders.clone());
        guard.requests.extend(cloned_requests.clone());
        guard.test_scenarios.extend(cloned_scenarios.clone());
        let root_folder = cloned_folders.first().cloned().unwrap_or(Value::Null);
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({
                "action": "duplicate_collection",
                "clonedFolders": cloned_folders,
                "clonedRequests": cloned_requests,
                "clonedScenarios": cloned_scenarios
            }),
        );
        tool_ok(json!({
            "duplicated": true,
            "collection": root_folder,
            "clonedFolderCount": cloned_folders.len(),
            "clonedRequestCount": cloned_requests.len(),
            "clonedScenarioCount": cloned_scenarios.len()
        }))
    }

    fn tool_delete_collection(&self, args: Value) -> Value {
        let Some(folder_id) = args
            .get("folderId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: folderId".into());
        };

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };

        if !guard
            .folders
            .iter()
            .any(|f| f["id"].as_str() == Some(folder_id))
        {
            return tool_error(format!("Collection or folder '{folder_id}' not found."));
        }

        // Collect target folder and all nested descendant folders.
        let mut to_delete: HashSet<String> = HashSet::new();
        to_delete.insert(folder_id.to_owned());
        loop {
            let mut added = false;
            for f in &guard.folders {
                let fid = f["id"].as_str().unwrap_or("");
                let pid = f["desktopParent"].as_str().unwrap_or("");
                if !fid.is_empty() && !to_delete.contains(fid) && to_delete.contains(pid) {
                    to_delete.insert(fid.to_owned());
                    added = true;
                }
            }
            if !added {
                break;
            }
        }

        let before_reqs = guard.requests.len();
        let before_scns = guard.test_scenarios.len();
        guard
            .folders
            .retain(|f| !to_delete.contains(f["id"].as_str().unwrap_or("")));
        guard
            .requests
            .retain(|r| !to_delete.contains(r["folderId"].as_str().unwrap_or("")));
        guard
            .test_scenarios
            .retain(|s| !to_delete.contains(s["folderId"].as_str().unwrap_or("")));
        let deleted_requests = before_reqs.saturating_sub(guard.requests.len());
        let deleted_scenarios = before_scns.saturating_sub(guard.test_scenarios.len());
        let mut deleted_folder_ids: Vec<String> = to_delete.into_iter().collect();
        deleted_folder_ids.sort();
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({
                "action": "delete_collection",
                "folderId": folder_id,
                "deletedFolderIds": deleted_folder_ids
            }),
        );
        tool_ok(json!({
            "deleted": true,
            "folderId": folder_id,
            "deletedFolderIds": deleted_folder_ids,
            "deletedRequestCount": deleted_requests,
            "deletedScenarioCount": deleted_scenarios
        }))
    }

    fn apply_optional_qa_fields(target: &mut serde_json::Map<String, Value>, args: &Value) {
        const QA_STR_FIELDS: &[&str] = &[
            "testId",
            "testedAt",
            "platform",
            "category",
            "description",
            "expected",
            "label",
            "testNote",
            "pic",
            "comment",
        ];
        for key in QA_STR_FIELDS {
            if let Some(val) = args.get(*key).and_then(Value::as_str) {
                let trimmed = val.trim();
                if trimmed.is_empty() {
                    target.remove(*key);
                } else {
                    target.insert((*key).to_owned(), Value::String(trimmed.to_owned()));
                }
            }
        }
        if let Some(res) = args.get("result").and_then(Value::as_str) {
            let norm = match res.trim().to_ascii_lowercase().as_str() {
                "pass" | "passed" => Some("passed"),
                "fail" | "failed" => Some("failed"),
                "blocked" => Some("blocked"),
                "retest" => Some("retest"),
                "untested" => Some("untested"),
                "" => None,
                _ => None,
            };
            if let Some(status) = norm {
                target.insert("result".into(), Value::String(status.to_owned()));
            } else {
                target.remove("result");
            }
        }
    }

    fn tool_create_scenario(&self, args: Value) -> Value {
        let Some(name) = args
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
        else {
            return tool_error("Missing required argument: name".into());
        };
        let role = args
            .get("role")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|r| !r.is_empty());
        let expected_status = args.get("expectedStatus").and_then(Value::as_u64);
        let variables = args
            .get("variables")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let folder_id = args
            .get("folderId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                guard
                    .folders
                    .first()
                    .and_then(|f| f["id"].as_str().map(ToOwned::to_owned))
            })
            .unwrap_or_else(|| "global".to_owned());

        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let new_id = generate_id("scn", seq);
        let mut scn_obj = json!({
            "id": new_id,
            "folderId": folder_id,
            "name": name,
            "enabled": true,
            "variables": Value::Object(variables),
        });
        if let Some(obj) = scn_obj.as_object_mut() {
            if let Some(r) = role {
                obj.insert("role".into(), Value::String(r.to_owned()));
            }
            if let Some(exp) = expected_status {
                obj.insert("expectedStatus".into(), Value::Number(exp.into()));
            }
            Self::apply_optional_qa_fields(obj, &args);
        }
        guard.test_scenarios.push(scn_obj.clone());
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "create_scenario", "scenario": scn_obj }),
        );
        tool_ok(json!({ "created": true, "scenario": scn_obj }))
    }

    fn tool_update_scenario(&self, args: Value) -> Value {
        let Some(scenario_id) = args
            .get("scenarioId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: scenarioId".into());
        };

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let Some(scn) = guard
            .test_scenarios
            .iter_mut()
            .find(|s| s["id"].as_str() == Some(scenario_id))
        else {
            return tool_error(format!("Scenario '{scenario_id}' not found."));
        };
        let Some(obj) = scn.as_object_mut() else {
            return tool_error("Invalid scenario entry.".into());
        };

        if let Some(name) = args.get("name").and_then(Value::as_str).map(str::trim) {
            if !name.is_empty() {
                obj.insert("name".into(), Value::String(name.to_owned()));
            }
        }
        if let Some(role) = args.get("role").and_then(Value::as_str).map(str::trim) {
            if role.is_empty() {
                obj.remove("role");
            } else {
                obj.insert("role".into(), Value::String(role.to_owned()));
            }
        }
        if let Some(enabled) = args.get("enabled").and_then(Value::as_bool) {
            obj.insert("enabled".into(), Value::Bool(enabled));
        }
        if let Some(exp) = args.get("expectedStatus").and_then(Value::as_u64) {
            if exp > 0 {
                obj.insert("expectedStatus".into(), Value::Number(exp.into()));
            } else {
                obj.remove("expectedStatus");
            }
        }
        if let Some(vars) = args.get("variables").and_then(Value::as_object) {
            obj.insert("variables".into(), Value::Object(vars.clone()));
        }
        Self::apply_optional_qa_fields(obj, &args);
        let updated = Value::Object(obj.clone());
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "update_scenario", "scenario": updated }),
        );
        tool_ok(json!({ "updated": true, "scenario": updated }))
    }

    fn tool_delete_scenario(&self, args: Value) -> Value {
        let Some(scenario_id) = args
            .get("scenarioId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: scenarioId".into());
        };

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let before = guard.test_scenarios.len();
        guard
            .test_scenarios
            .retain(|s| s["id"].as_str() != Some(scenario_id));
        if guard.test_scenarios.len() == before {
            return tool_error(format!("Scenario '{scenario_id}' not found."));
        }
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "delete_scenario", "scenarioId": scenario_id }),
        );
        tool_ok(json!({ "deleted": true, "scenarioId": scenario_id }))
    }

    fn tool_delete_scenario_image(&self, args: Value) -> Value {
        let Some(scenario_id) = args
            .get("scenarioId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: scenarioId".into());
        };
        let stage_filter = args
            .get("stage")
            .and_then(Value::as_str)
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .filter(|s| !s.is_empty());
        let image_id_filter = args
            .get("imageId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty());

        if stage_filter.is_none() && image_id_filter.is_none() {
            return tool_error("Provide either stage ('before' or 'after') or imageId.".into());
        }

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let Some(scn) = guard
            .test_scenarios
            .iter_mut()
            .find(|s| s["id"].as_str() == Some(scenario_id))
        else {
            return tool_error(format!("Scenario '{scenario_id}' not found."));
        };
        let removed_count = if let Some(list) = scn
            .get_mut("evidenceImages")
            .and_then(Value::as_array_mut)
        {
            let before = list.len();
            list.retain(|img| {
                if let Some(target_id) = image_id_filter {
                    if img["id"].as_str() == Some(target_id) {
                        return false;
                    }
                }
                if let Some(target_stage) = stage_filter.as_deref() {
                    let img_stage = img["stage"]
                        .as_str()
                        .map(str::to_ascii_lowercase)
                        .unwrap_or_else(|| "after".to_owned());
                    let normalized = if img_stage == "before" { "before" } else { "after" };
                    let want = if target_stage == "before" { "before" } else { "after" };
                    if normalized == want {
                        return false;
                    }
                }
                true
            });
            before.saturating_sub(list.len())
        } else {
            0
        };
        let remaining = scn
            .get("evidenceImages")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({
                "action": "delete_scenario_image",
                "scenarioId": scenario_id,
                "stage": stage_filter,
                "imageId": image_id_filter
            }),
        );
        tool_ok(json!({
            "deleted": removed_count > 0,
            "removedCount": removed_count,
            "remainingCount": remaining,
            "scenarioId": scenario_id
        }))
    }

    fn tool_attach_scenario_attachment(&self, args: Value) -> Value {
        const MAX_ATT_BYTES: usize = 5 * 1024 * 1024;
        let Some(scenario_id) = args
            .get("scenarioId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: scenarioId".into());
        };

        let file_path = args
            .get("filePath")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|p| !p.is_empty());
        let link_url = args
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|u| !u.is_empty());
        let custom_name = args
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty());

        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let att_id = generate_id("att", seq);
        let added_at = now_ms().to_string();

        let att_obj = if let Some(path_str) = file_path {
            let path = Path::new(path_str);
            let bytes = match std::fs::read(path) {
                Ok(b) => b,
                Err(e) => return tool_error(format!("Could not read filePath '{path_str}': {e}")),
            };
            if bytes.len() > MAX_ATT_BYTES {
                return tool_error("Attachment file exceeds 5 MiB limit.".into());
            }
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
                .unwrap_or_default();
            let mime = match ext.as_str() {
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "webp" => "image/webp",
                "gif" => "image/gif",
                "webm" => "video/webm",
                "mp4" => "video/mp4",
                "ogg" | "ogv" => "video/ogg",
                "mov" => "video/quicktime",
                "pdf" => "application/pdf",
                "json" => "application/json",
                "csv" => "text/csv",
                "txt" | "log" | "md" => "text/plain",
                "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                "zip" => "application/zip",
                _ => "application/octet-stream",
            };
            let default_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("attachment");
            let name = custom_name.unwrap_or(default_name);
            let data_url = format!("data:{mime};base64,{}", STANDARD.encode(&bytes));
            json!({
                "id": att_id,
                "name": name,
                "kind": "file",
                "dataUrl": data_url,
                "mimeType": mime,
                "sizeBytes": bytes.len(),
                "addedAt": added_at
            })
        } else if let Some(url_str) = link_url {
            let name = custom_name.unwrap_or(url_str);
            json!({
                "id": att_id,
                "name": name,
                "kind": "link",
                "url": url_str,
                "addedAt": added_at
            })
        } else {
            return tool_error("Provide either filePath or url.".into());
        };

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let Some(scn) = guard
            .test_scenarios
            .iter_mut()
            .find(|s| s["id"].as_str() == Some(scenario_id))
        else {
            return tool_error(format!("Scenario '{scenario_id}' not found."));
        };
        let Some(scn_obj) = scn.as_object_mut() else {
            return tool_error("Invalid scenario entry.".into());
        };
        let arr = scn_obj
            .entry("attachments")
            .or_insert_with(|| Value::Array(Vec::new()));
        let Some(list) = arr.as_array_mut() else {
            return tool_error("Invalid attachments field.".into());
        };
        list.push(att_obj.clone());
        let total = list.len();
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({
                "action": "attach_scenario_attachment",
                "scenarioId": scenario_id,
                "attachment": att_obj
            }),
        );
        tool_ok(json!({
            "attached": true,
            "scenarioId": scenario_id,
            "attachmentCount": total,
            "attachment": {
                "id": att_obj["id"],
                "name": att_obj["name"],
                "kind": att_obj["kind"]
            }
        }))
    }

    fn tool_delete_scenario_attachment(&self, args: Value) -> Value {
        let Some(scenario_id) = args
            .get("scenarioId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: scenarioId".into());
        };
        let Some(attachment_id) = args
            .get("attachmentId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: attachmentId".into());
        };

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let Some(scn) = guard
            .test_scenarios
            .iter_mut()
            .find(|s| s["id"].as_str() == Some(scenario_id))
        else {
            return tool_error(format!("Scenario '{scenario_id}' not found."));
        };
        let removed = if let Some(list) = scn.get_mut("attachments").and_then(Value::as_array_mut) {
            let before = list.len();
            list.retain(|a| a["id"].as_str() != Some(attachment_id));
            list.len() < before
        } else {
            false
        };
        let remaining = scn
            .get("attachments")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        drop(guard);

        if !removed {
            return tool_error(format!(
                "Attachment '{attachment_id}' not found on scenario '{scenario_id}'."
            ));
        }

        self.emit_event(
            "mcp://workspace-mutated",
            json!({
                "action": "delete_scenario_attachment",
                "scenarioId": scenario_id,
                "attachmentId": attachment_id
            }),
        );
        tool_ok(json!({
            "deleted": true,
            "scenarioId": scenario_id,
            "attachmentId": attachment_id,
            "remainingCount": remaining
        }))
    }

    fn tool_attach_scenario_image(&self, args: Value) -> Value {
        const MAX_IMAGE_BYTES: usize = 2 * 1024 * 1024;
        const MAX_VIDEO_BYTES: usize = 15 * 1024 * 1024;

        let Some(scenario_id) = args
            .get("scenarioId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: scenarioId".into());
        };

        let image_path = args
            .get("imagePath")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|p| !p.is_empty());
        let image_base64 = args
            .get("imageBase64")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|b| !b.is_empty());

        let (data_url, default_name, media_type) = if let Some(path_str) = image_path {
            let path = Path::new(path_str);
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
                .unwrap_or_default();
            let (mime, kind, max_bytes) = match ext.as_str() {
                "png" => ("image/png", "image", MAX_IMAGE_BYTES),
                "jpg" | "jpeg" => ("image/jpeg", "image", MAX_IMAGE_BYTES),
                "webp" => ("image/webp", "image", MAX_IMAGE_BYTES),
                "gif" => ("image/gif", "image", MAX_IMAGE_BYTES),
                "webm" => ("video/webm", "video", MAX_VIDEO_BYTES),
                "mp4" => ("video/mp4", "video", MAX_VIDEO_BYTES),
                "ogg" | "ogv" => ("video/ogg", "video", MAX_VIDEO_BYTES),
                "mov" => ("video/quicktime", "video", MAX_VIDEO_BYTES),
                _ => {
                    return tool_error(
                        "Unsupported media extension. Use .png, .jpg, .jpeg, .webp, .gif, .webm, .mp4, .ogg, or .mov."
                            .into(),
                    );
                }
            };
            let bytes = match std::fs::read(path) {
                Ok(b) => b,
                Err(e) => return tool_error(format!("Could not read imagePath '{path_str}': {e}")),
            };
            if bytes.len() > max_bytes {
                let limit_mb = max_bytes / (1024 * 1024);
                return tool_error(format!("Media file exceeds {limit_mb} MiB limit."));
            }
            let fallback_name = if kind == "video" {
                "recording.webm"
            } else {
                "screenshot.png"
            };
            let file_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(fallback_name)
                .to_owned();
            (
                format!("data:{mime};base64,{}", STANDARD.encode(&bytes)),
                file_name,
                kind,
            )
        } else if let Some(raw_b64) = image_base64 {
            if raw_b64.starts_with("data:image/") {
                if raw_b64.len() > (MAX_IMAGE_BYTES * 4) / 3 + 128 {
                    return tool_error("Image data URL exceeds 2 MiB limit.".into());
                }
                (raw_b64.to_owned(), "screenshot.png".to_owned(), "image")
            } else if raw_b64.starts_with("data:video/") {
                if raw_b64.len() > (MAX_VIDEO_BYTES * 4) / 3 + 128 {
                    return tool_error("Video data URL exceeds 15 MiB limit.".into());
                }
                (raw_b64.to_owned(), "recording.webm".to_owned(), "video")
            } else {
                let decoded = match STANDARD.decode(raw_b64) {
                    Ok(b) => b,
                    Err(e) => return tool_error(format!("Invalid base64 media data: {e}")),
                };
                let (mime, kind, max_bytes, fallback) = if decoded.starts_with(b"\x89PNG") {
                    ("image/png", "image", MAX_IMAGE_BYTES, "screenshot.png")
                } else if decoded.starts_with(b"\xff\xd8\xff") {
                    ("image/jpeg", "image", MAX_IMAGE_BYTES, "screenshot.jpg")
                } else if decoded.starts_with(b"RIFF") && decoded.get(8..12) == Some(b"WEBP") {
                    ("image/webp", "image", MAX_IMAGE_BYTES, "screenshot.webp")
                } else if decoded.starts_with(b"GIF8") {
                    ("image/gif", "image", MAX_IMAGE_BYTES, "screenshot.gif")
                } else if decoded.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
                    ("video/webm", "video", MAX_VIDEO_BYTES, "recording.webm")
                } else if decoded.get(4..8) == Some(b"ftyp") {
                    ("video/mp4", "video", MAX_VIDEO_BYTES, "recording.mp4")
                } else {
                    ("image/png", "image", MAX_IMAGE_BYTES, "screenshot.png")
                };
                if decoded.len() > max_bytes {
                    let limit_mb = max_bytes / (1024 * 1024);
                    return tool_error(format!("Media exceeds {limit_mb} MiB limit."));
                }
                (
                    format!("data:{mime};base64,{}", STANDARD.encode(&decoded)),
                    fallback.to_owned(),
                    kind,
                )
            }
        } else {
            return tool_error("Provide either imagePath or imageBase64.".into());
        };

        let name = args
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .unwrap_or(&default_name)
            .to_owned();
        let stage = match args
            .get("stage")
            .and_then(Value::as_str)
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("before") => "before",
            Some("after") | Some("result") | None => "after",
            Some(other) => {
                return tool_error(format!(
                    "Invalid stage '{other}'. Use 'before' or 'after'."
                ));
            }
        };

        let caption = args
            .get("caption")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|c| !c.is_empty());

        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let id_prefix = if media_type == "video" { "vid" } else { "img" };
        let mut img_obj = json!({
            "id": generate_id(id_prefix, seq),
            "name": name,
            "dataUrl": data_url,
            "addedAt": now_ms().to_string(),
            "stage": stage,
            "mediaType": media_type
        });
        if let Some(cap) = caption {
            img_obj["caption"] = Value::String(cap.to_owned());
        }

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let Some(scn) = guard
            .test_scenarios
            .iter_mut()
            .find(|s| s["id"].as_str() == Some(scenario_id))
        else {
            return tool_error(format!("Scenario '{scenario_id}' not found."));
        };

        let Some(scn_obj) = scn.as_object_mut() else {
            return tool_error("Invalid scenario entry.".into());
        };
        let arr = scn_obj
            .entry("evidenceImages")
            .or_insert_with(|| Value::Array(Vec::new()));
        let Some(list) = arr.as_array_mut() else {
            return tool_error("Invalid evidenceImages field.".into());
        };
        let mut before_img: Option<Value> = None;
        let mut after_img: Option<Value> = None;
        for existing in list.drain(..) {
            let existing_stage = existing
                .get("stage")
                .and_then(Value::as_str)
                .map(str::to_ascii_lowercase);
            if existing_stage.as_deref() == Some("before") {
                before_img = Some(existing);
            } else {
                after_img = Some(existing);
            }
        }
        if stage == "before" {
            before_img = Some(img_obj.clone());
        } else {
            after_img = Some(img_obj.clone());
        }
        if let Some(b) = before_img {
            list.push(b);
        }
        if let Some(a) = after_img {
            list.push(a);
        }
        let total = list.len();
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({
                "action": "attach_scenario_image",
                "scenarioId": scenario_id,
                "image": img_obj
            }),
        );
        tool_ok(json!({
            "attached": true,
            "scenarioId": scenario_id,
            "imageCount": total,
            "image": {
                "id": img_obj["id"],
                "name": img_obj["name"],
                "addedAt": img_obj["addedAt"]
            }
        }))
    }

    fn tool_create_request(&self, args: Value) -> Value {
        let Some(name) = args
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
        else {
            return tool_error("Missing required argument: name".into());
        };
        let Some(url) = args.get("url").and_then(Value::as_str) else {
            return tool_error("Missing required argument: url".into());
        };
        let method = args
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("GET")
            .trim()
            .to_ascii_uppercase();
        let workspace = match self.workspace.read() {
            Ok(g) => g.clone(),
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let folder_id = args
            .get("folderId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                workspace
                    .folders
                    .first()
                    .and_then(|f| f["id"].as_str().map(ToOwned::to_owned))
            })
            .unwrap_or_default();
        if folder_id.is_empty() {
            return tool_error("No folder exists in workspace to hold the new request.".into());
        }
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let new_id = generate_id("req", seq);
        let headers = args
            .get("headers")
            .and_then(Value::as_object)
            .map(|obj| {
                obj.iter()
                    .enumerate()
                    .map(|(i, (k, v))| {
                        json!({
                            "id": format!("hdr_{seq}_{i}"),
                            "key": k,
                            "value": v.as_str().unwrap_or(""),
                            "description": "",
                            "enabled": true
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let body_content = args.get("body").and_then(Value::as_str).unwrap_or("");
        let body_mode = args
            .get("bodyMode")
            .and_then(Value::as_str)
            .unwrap_or_else(|| if body_content.is_empty() { "none" } else { "json" });
        let req_obj = json!({
            "id": new_id,
            "folderId": folder_id,
            "name": name,
            "method": method,
            "url": url,
            "params": [],
            "headers": headers,
            "auth": {
                "type": "none",
                "bearerToken": "",
                "apiKeyName": "",
                "apiKeyValue": "",
                "apiKeyIn": "header",
                "basicUsername": "",
                "basicPassword": ""
            },
            "bodyMode": body_mode,
            "bodyContent": body_content,
            "formBody": [],
            "assertions": [],
            "updatedAt": now_ms().to_string()
        });
        if let Ok(mut guard) = self.workspace.write() {
            guard.requests.push(req_obj.clone());
        }
        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "create_request", "request": req_obj }),
        );
        tool_ok(json!({ "created": true, "request": req_obj }))
    }

    fn tool_update_request(&self, args: Value) -> Value {
        let Some(req_id) = args.get("requestId").and_then(Value::as_str) else {
            return tool_error("Missing required argument: requestId".into());
        };
        let mut updated_obj = None;
        if let Ok(mut guard) = self.workspace.write()
            && let Some(existing) = guard
                .requests
                .iter_mut()
                .find(|r| r["id"].as_str() == Some(req_id))
            && let Some(obj) = existing.as_object_mut()
        {
            if let Some(name) = args.get("name").and_then(Value::as_str) {
                obj.insert("name".into(), Value::String(name.to_owned()));
            }
            if let Some(method) = args.get("method").and_then(Value::as_str) {
                obj.insert(
                    "method".into(),
                    Value::String(method.trim().to_ascii_uppercase()),
                );
            }
            if let Some(url) = args.get("url").and_then(Value::as_str) {
                obj.insert("url".into(), Value::String(url.to_owned()));
            }
            if let Some(body_mode) = args.get("bodyMode").and_then(Value::as_str) {
                obj.insert("bodyMode".into(), Value::String(body_mode.to_owned()));
            }
            if let Some(body) = args.get("body").and_then(Value::as_str) {
                obj.insert("bodyContent".into(), Value::String(body.to_owned()));
            }
            if let Some(hdrs) = args.get("headers").and_then(Value::as_object) {
                let seq = self.seq.fetch_add(1, Ordering::Relaxed);
                let arr = hdrs
                    .iter()
                    .enumerate()
                    .map(|(i, (k, v))| {
                        json!({
                            "id": format!("hdr_{seq}_{i}"),
                            "key": k,
                            "value": v.as_str().unwrap_or(""),
                            "description": "",
                            "enabled": true
                        })
                    })
                    .collect();
                obj.insert("headers".into(), Value::Array(arr));
            }
            if let Some(params) = args.get("parameters").and_then(Value::as_object) {
                let seq = self.seq.fetch_add(1, Ordering::Relaxed);
                let arr = params
                    .iter()
                    .enumerate()
                    .map(|(i, (k, v))| {
                        json!({
                            "id": format!("prm_{seq}_{i}"),
                            "key": k,
                            "value": v.as_str().unwrap_or(""),
                            "description": "",
                            "enabled": true
                        })
                    })
                    .collect();
                obj.insert("parameters".into(), Value::Array(arr));
            }
            if let Some(folder_id) = args
                .get("folderId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|id| !id.is_empty())
            {
                obj.insert("folderId".into(), Value::String(folder_id.to_owned()));
            }
            if let Some(assertions) = args.get("assertions").and_then(Value::as_array) {
                obj.insert("assertions".into(), Value::Array(assertions.clone()));
            }
            if let Some(pre) = args.get("preRequestScript").and_then(Value::as_str) {
                obj.insert("preRequestScript".into(), Value::String(pre.to_owned()));
            }
            if let Some(post) = args.get("postRequestScript").and_then(Value::as_str) {
                obj.insert("postRequestScript".into(), Value::String(post.to_owned()));
            }
            updated_obj = Some(Value::Object(obj.clone()));
        }
        let Some(updated) = updated_obj else {
            return tool_error(format!("Request '{req_id}' not found."));
        };
        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "update_request", "request": updated }),
        );
        tool_ok(json!({ "updated": true, "request": updated }))
    }

    fn tool_set_environment_variable(&self, args: Value) -> Value {
        let Some(key) = args
            .get("key")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|k| !k.is_empty())
        else {
            return tool_error("Missing required argument: key".into());
        };
        let Some(value) = args.get("value").and_then(Value::as_str) else {
            return tool_error("Missing required argument: value".into());
        };
        let target_env_id = args.get("environmentId").and_then(Value::as_str);
        let is_secret = args.get("isSecret").and_then(Value::as_bool).unwrap_or(false);

        let mut env_id_used = String::new();
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let updated = if let Ok(mut guard) = self.workspace.write() {
            let desired = target_env_id
                .filter(|id| !id.is_empty())
                .unwrap_or(&guard.active_env_id)
                .to_owned();
            if let Some(env) = guard
                .environments
                .iter_mut()
                .find(|e| e["id"].as_str() == Some(desired.as_str()))
            {
                env_id_used = env["id"].as_str().unwrap_or("").to_owned();
                if let Some(vars) = env.get_mut("variables").and_then(Value::as_array_mut) {
                    if let Some(found) = vars
                        .iter_mut()
                        .find(|v| v["key"].as_str().map(str::trim) == Some(key))
                    {
                        if let Some(obj) = found.as_object_mut() {
                            obj.insert("currentValue".into(), Value::String(value.to_owned()));
                            obj.insert("enabled".into(), Value::Bool(true));
                        }
                    } else {
                        vars.push(json!({
                            "id": format!("var_{seq}"),
                            "key": key,
                            "initialValue": "",
                            "currentValue": value,
                            "isSecret": is_secret,
                            "enabled": true
                        }));
                    }
                    true
                } else {
                    false
                }
            } else {
                false
            }
        } else {
            false
        };
        if !updated {
            return tool_error("Target environment not found.".into());
        }
        self.emit_event(
            "mcp://workspace-mutated",
            json!({
                "action": "set_environment_variable",
                "environmentId": env_id_used,
                "key": key,
                "value": value,
                "isSecret": is_secret
            }),
        );
        tool_ok(json!({
            "updated": true,
            "environmentId": env_id_used,
            "key": key
        }))
    }

    fn tool_delete_request(&self, args: Value) -> Value {
        let Some(request_id) = args
            .get("requestId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: requestId".into());
        };

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let before = guard.requests.len();
        guard
            .requests
            .retain(|r| r["id"].as_str() != Some(request_id));
        if guard.requests.len() == before {
            return tool_error(format!("Request '{request_id}' not found."));
        }
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "delete_request", "requestId": request_id }),
        );
        tool_ok(json!({ "deleted": true, "requestId": request_id }))
    }

    fn tool_create_environment(&self, args: Value) -> Value {
        let Some(name) = args
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
        else {
            return tool_error("Missing required argument: name".into());
        };
        let description = args
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        let vars_obj = args
            .get("variables")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let env_id = generate_id("env", seq);
        let mut variables: Vec<Value> = Vec::new();
        for (idx, (k, v)) in vars_obj.into_iter().enumerate() {
            let trimmed = k.trim();
            if trimmed.is_empty() {
                continue;
            }
            let val_str = v.as_str().map(ToOwned::to_owned).unwrap_or_else(|| v.to_string());
            variables.push(json!({
                "id": format!("var_{seq}_{idx}"),
                "key": trimmed,
                "initialValue": val_str,
                "currentValue": val_str,
                "isSecret": false,
                "enabled": true
            }));
        }

        let env_obj = json!({
            "id": env_id,
            "name": name,
            "description": description,
            "variables": variables
        });

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        guard.environments.push(env_obj.clone());
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "create_environment", "environment": env_obj }),
        );
        tool_ok(json!({ "created": true, "environment": env_obj }))
    }

    fn tool_delete_environment_variable(&self, args: Value) -> Value {
        let Some(key) = args
            .get("key")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|k| !k.is_empty())
        else {
            return tool_error("Missing required argument: key".into());
        };
        let target_env_id = args.get("environmentId").and_then(Value::as_str);

        let env_id_used: String;
        let mut removed = false;
        if let Ok(mut guard) = self.workspace.write() {
            let desired = target_env_id
                .filter(|id| !id.is_empty())
                .unwrap_or(&guard.active_env_id)
                .to_owned();
            if let Some(env) = guard
                .environments
                .iter_mut()
                .find(|e| e["id"].as_str() == Some(desired.as_str()))
            {
                env_id_used = env["id"].as_str().unwrap_or("").to_owned();
                if let Some(vars) = env.get_mut("variables").and_then(Value::as_array_mut) {
                    let before = vars.len();
                    vars.retain(|v| v["key"].as_str().map(str::trim) != Some(key));
                    removed = vars.len() < before;
                }
            } else {
                return tool_error("Target environment not found.".into());
            }
        } else {
            return tool_error("Workspace unavailable".into());
        }

        if !removed {
            return tool_error(format!("Variable '{key}' not found in environment '{env_id_used}'."));
        }

        self.emit_event(
            "mcp://workspace-mutated",
            json!({
                "action": "delete_environment_variable",
                "environmentId": env_id_used,
                "key": key
            }),
        );
        tool_ok(json!({
            "deleted": true,
            "environmentId": env_id_used,
            "key": key
        }))
    }

    fn tool_duplicate_request(&self, args: Value) -> Value {
        let Some(request_id) = args
            .get("requestId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: requestId".into());
        };
        let target_folder = args
            .get("folderId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned);
        let custom_name = args
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(ToOwned::to_owned);

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let Some(source) = guard
            .requests
            .iter()
            .find(|r| r["id"].as_str() == Some(request_id))
            .cloned()
        else {
            return tool_error(format!("Request '{request_id}' not found."));
        };
        let mut copy = source;
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let new_id = generate_id("req", seq);
        let orig_name = copy["name"].as_str().unwrap_or("Request").to_owned();
        if let Some(obj) = copy.as_object_mut() {
            obj.insert("id".into(), Value::String(new_id));
            obj.insert(
                "name".into(),
                Value::String(custom_name.unwrap_or_else(|| format!("{orig_name} (Copy)"))),
            );
            if let Some(fid) = target_folder {
                obj.insert("folderId".into(), Value::String(fid));
            }
        }
        guard.requests.push(copy.clone());
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "duplicate_request", "request": copy }),
        );
        tool_ok(json!({ "duplicated": true, "request": copy }))
    }

    fn tool_update_environment(&self, args: Value) -> Value {
        let Some(env_id) = args
            .get("environmentId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: environmentId".into());
        };
        let new_name = args
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty());
        let new_desc = args.get("description").and_then(Value::as_str);
        let set_active = args.get("setActive").and_then(Value::as_bool);

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let Some(env) = guard
            .environments
            .iter_mut()
            .find(|e| e["id"].as_str() == Some(env_id))
        else {
            return tool_error(format!("Environment '{env_id}' not found."));
        };
        let Some(obj) = env.as_object_mut() else {
            return tool_error("Invalid environment entry.".into());
        };
        if let Some(name) = new_name {
            obj.insert("name".into(), Value::String(name.to_owned()));
        }
        if let Some(desc) = new_desc {
            obj.insert("description".into(), Value::String(desc.to_owned()));
        }
        let updated = Value::Object(obj.clone());
        if set_active == Some(true) {
            guard.active_env_id = env_id.to_owned();
        }
        let is_active = guard.active_env_id == env_id;
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({
                "action": "update_environment",
                "environment": updated,
                "setActive": set_active == Some(true)
            }),
        );
        tool_ok(json!({ "updated": true, "active": is_active, "environment": updated }))
    }

    fn tool_duplicate_environment(&self, args: Value) -> Value {
        let Some(env_id) = args
            .get("environmentId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: environmentId".into());
        };
        let custom_name = args
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(ToOwned::to_owned);

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let Some(source) = guard
            .environments
            .iter()
            .find(|e| e["id"].as_str() == Some(env_id))
            .cloned()
        else {
            return tool_error(format!("Environment '{env_id}' not found."));
        };
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let new_id = generate_id("env", seq);
        let orig_name = source["name"].as_str().unwrap_or("Environment").to_owned();
        let mut copy = source;
        if let Some(obj) = copy.as_object_mut() {
            obj.insert("id".into(), Value::String(new_id));
            obj.insert(
                "name".into(),
                Value::String(custom_name.unwrap_or_else(|| format!("{orig_name} (Copy)"))),
            );
        }
        guard.environments.push(copy.clone());
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "duplicate_environment", "environment": copy }),
        );
        tool_ok(json!({ "duplicated": true, "environment": copy }))
    }

    fn tool_delete_environment(&self, args: Value) -> Value {
        let Some(env_id) = args
            .get("environmentId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: environmentId".into());
        };

        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let before = guard.environments.len();
        guard
            .environments
            .retain(|e| e["id"].as_str() != Some(env_id));
        if guard.environments.len() == before {
            return tool_error(format!("Environment '{env_id}' not found."));
        }
        let next_active = if guard.active_env_id == env_id {
            guard.active_env_id = guard
                .environments
                .first()
                .and_then(|e| e["id"].as_str())
                .unwrap_or("")
                .to_owned();
            Some(guard.active_env_id.clone())
        } else {
            None
        };
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({
                "action": "delete_environment",
                "environmentId": env_id,
                "nextActiveEnvId": next_active
            }),
        );
        tool_ok(json!({ "deleted": true, "environmentId": env_id, "nextActiveEnvId": next_active }))
    }

    fn tool_create_test_case(&self, args: Value) -> Value {
        let Some(title) = args
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty())
        else {
            return tool_error("Missing required argument: title".into());
        };
        let priority = match args
            .get("priority")
            .and_then(Value::as_str)
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("low") => "low",
            Some("high") => "high",
            Some("critical") => "critical",
            _ => "medium",
        };
        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let section_id = args
            .get("sectionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                guard
                    .folders
                    .first()
                    .and_then(|f| f["id"].as_str().map(ToOwned::to_owned))
            })
            .unwrap_or_else(|| "global".to_owned());

        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let tc_id = generate_id("tc", seq);
        let mut tc_obj = json!({
            "id": tc_id,
            "sectionId": section_id,
            "title": title,
            "priority": priority
        });
        if let Some(obj) = tc_obj.as_object_mut() {
            if let Some(pre) = args.get("preconditions").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                obj.insert("preconditions".into(), Value::String(pre.to_owned()));
            }
            if let Some(req_id) = args.get("requestId").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                obj.insert("requestId".into(), Value::String(req_id.to_owned()));
            }
            if let Some(exp) = args.get("expectedResult").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                obj.insert("expectedResult".into(), Value::String(exp.to_owned()));
            }
        }
        guard.test_cases.push(tc_obj.clone());
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "create_test_case", "testCase": tc_obj }),
        );
        tool_ok(json!({ "created": true, "testCase": tc_obj }))
    }

    fn tool_update_test_case(&self, args: Value) -> Value {
        let Some(tc_id) = args
            .get("testCaseId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: testCaseId".into());
        };
        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let Some(tc) = guard
            .test_cases
            .iter_mut()
            .find(|c| c["id"].as_str() == Some(tc_id))
        else {
            return tool_error(format!("Test case '{tc_id}' not found."));
        };
        let Some(obj) = tc.as_object_mut() else {
            return tool_error("Invalid test case entry.".into());
        };
        if let Some(title) = args.get("title").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("title".into(), Value::String(title.to_owned()));
        }
        if let Some(prio) = args.get("priority").and_then(Value::as_str).map(str::trim).map(str::to_ascii_lowercase) {
            if matches!(prio.as_str(), "low" | "medium" | "high" | "critical") {
                obj.insert("priority".into(), Value::String(prio));
            }
        }
        if let Some(sec) = args.get("sectionId").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("sectionId".into(), Value::String(sec.to_owned()));
        }
        for (arg_k, field_k) in [
            ("preconditions", "preconditions"),
            ("requestId", "requestId"),
            ("expectedResult", "expectedResult"),
        ] {
            if let Some(val) = args.get(arg_k).and_then(Value::as_str).map(str::trim) {
                if val.is_empty() {
                    obj.remove(field_k);
                } else {
                    obj.insert(field_k.into(), Value::String(val.to_owned()));
                }
            }
        }
        let updated = Value::Object(obj.clone());
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "update_test_case", "testCase": updated }),
        );
        tool_ok(json!({ "updated": true, "testCase": updated }))
    }

    fn tool_delete_test_case(&self, args: Value) -> Value {
        let Some(tc_id) = args
            .get("testCaseId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return tool_error("Missing required argument: testCaseId".into());
        };
        let mut guard = match self.workspace.write() {
            Ok(g) => g,
            Err(_) => return tool_error("Workspace unavailable".into()),
        };
        let before = guard.test_cases.len();
        guard
            .test_cases
            .retain(|c| c["id"].as_str() != Some(tc_id));
        if guard.test_cases.len() == before {
            return tool_error(format!("Test case '{tc_id}' not found."));
        }
        drop(guard);

        self.emit_event(
            "mcp://workspace-mutated",
            json!({ "action": "delete_test_case", "testCaseId": tc_id }),
        );
        tool_ok(json!({ "deleted": true, "testCaseId": tc_id }))
    }
}

fn build_environment_list(
    workspace: &WorkspaceSnapshot,
    include_values: bool,
    mask_secrets: bool,
) -> Vec<Value> {
    workspace
        .environments
        .iter()
        .map(|env| {
            let id = env["id"].as_str().unwrap_or("");
            let vars = env["variables"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .map(|v| {
                            let is_secret = v["isSecret"].as_bool() == Some(true);
                            let raw_val = v["currentValue"]
                                .as_str()
                                .or_else(|| v["initialValue"].as_str())
                                .unwrap_or("");
                            let value = if !include_values {
                                Value::Null
                            } else if mask_secrets && is_secret {
                                Value::String(mask_secret_string(raw_val))
                            } else {
                                Value::String(raw_val.to_owned())
                            };
                            json!({
                                "key": v["key"],
                                "enabled": v["enabled"],
                                "isSecret": is_secret,
                                "value": value
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            json!({
                "id": id,
                "name": env["name"],
                "description": env["description"],
                "active": id == workspace.active_env_id,
                "variables": vars
            })
        })
        .collect()
}

fn format_studio_response(resp: &StudioResponse) -> Value {
    let (body, truncated) = truncate_text(&resp.body, MAX_RESPONSE_BODY_BYTES);
    let data = json!({
        "status": resp.status,
        "statusText": resp.status_text,
        "durationMs": resp.duration_ms,
        "finalUrl": resp.final_url,
        "headers": resp.headers,
        "sizeBytes": resp.size_bytes,
        "truncated": truncated,
        "body": body
    });
    tool_ok(data)
}

fn tool_ok(data: Value) -> Value {
    json!({
        "content": [{ "type": "text", "text": serde_json::to_string_pretty(&data).unwrap_or_else(|_| data.to_string()) }],
        "structuredContent": data,
        "isError": false
    })
}

fn tool_error(text: String) -> Value {
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": true
    })
}

fn rpc_error(id: Value, code: i32, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message }
    })
}

fn tool_definitions(disabled_tools: &[String]) -> Vec<Value> {
    let mut tools = vec![
        json!({
            "name": "list_collections",
            "description": "List collections and folders in the running PostDove Desktop workspace.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "parentId": { "type": "string", "description": "Optional parent folder ID filter." }
                }
            },
            "annotations": { "readOnlyHint": true }
        }),
        json!({
            "name": "list_requests",
            "description": "List or search saved HTTP requests inside PostDove.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "folderId": { "type": "string", "description": "Filter by folder/collection ID." },
                    "method": { "type": "string", "description": "Filter by HTTP method (GET, POST, PUT, PATCH, DELETE)." },
                    "query": { "type": "string", "description": "Case-insensitive substring match against request name or URL." }
                }
            },
            "annotations": { "readOnlyHint": true }
        }),
        json!({
            "name": "get_request",
            "description": "Inspect full configuration (URL, headers, params, auth, body, scripts) of one saved request.",
            "inputSchema": {
                "type": "object",
                "required": ["requestId"],
                "additionalProperties": false,
                "properties": {
                    "requestId": { "type": "string", "description": "Saved request ID from list_requests." }
                }
            },
            "annotations": { "readOnlyHint": true }
        }),
        json!({
            "name": "list_environments",
            "description": "List PostDove environments and their variable keys/values (secret variables are masked when secret protection is enabled).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "includeValues": { "type": "boolean", "default": true }
                }
            },
            "annotations": { "readOnlyHint": true }
        }),
        json!({
            "name": "list_scenarios",
            "description": "List TestRail-style test scenarios (role, email, password, expectedStatus, variables) in PostDove.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "folderId": { "type": "string", "description": "Optional collection/folder ID filter." }
                }
            },
            "annotations": { "readOnlyHint": true }
        }),
        json!({
            "name": "list_test_cases",
            "description": "List TestRail test cases (title, priority, preconditions, expectedResult, linked requestId) in PostDove.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "sectionId": { "type": "string", "description": "Optional collection/folder section ID filter." }
                }
            },
            "annotations": { "readOnlyHint": true }
        }),
        json!({
            "name": "send_saved_request",
            "description": "Execute a saved PostDove request using the active (or specified) environment and collection variables, recording the call in History.",
            "inputSchema": {
                "type": "object",
                "required": ["requestId"],
                "additionalProperties": false,
                "properties": {
                    "requestId": { "type": "string", "description": "Saved request ID to execute." },
                    "environmentId": { "type": "string", "description": "Optional environment ID or name overriding active environment." },
                    "overrides": {
                        "type": "object",
                        "description": "Optional runtime overrides for method, url, headers, queryParams, or body.",
                        "additionalProperties": false,
                        "properties": {
                            "method": { "type": "string" },
                            "url": { "type": "string" },
                            "headers": { "type": "object", "additionalProperties": { "type": "string" } },
                            "queryParams": { "type": "object", "additionalProperties": { "type": "string" } },
                            "body": { "type": "string" }
                        }
                    }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": true }
        }),
        json!({
            "name": "send_http_request",
            "description": "Send one ad-hoc HTTP, HTTPS, or /api/sandbox request directly through PostDove.",
            "inputSchema": {
                "type": "object",
                "required": ["url"],
                "additionalProperties": false,
                "properties": {
                    "url": { "type": "string", "description": "Complete HTTP, HTTPS, or /api/sandbox/... URL." },
                    "method": { "type": "string", "default": "GET" },
                    "headers": {
                        "description": "Either JSON object of header pairs or 'Name: value' lines.",
                        "oneOf": [
                            { "type": "string" },
                            { "type": "object", "additionalProperties": { "type": "string" } }
                        ]
                    },
                    "body": { "type": "string", "description": "Raw request body." },
                    "bearer": { "type": "string", "description": "Optional Bearer token." }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": true }
        }),
    ];

    tools.extend([
            json!({
                "name": "create_collection",
                "description": "Create a new top-level collection or subfolder inside an existing collection in PostDove.",
                "inputSchema": {
                    "type": "object",
                    "required": ["name"],
                    "additionalProperties": false,
                    "properties": {
                        "name": { "type": "string", "description": "Collection or folder name." },
                        "description": { "type": "string", "description": "Optional description." },
                        "parentId": { "type": "string", "description": "Optional parent collection/folder ID to create a subfolder." }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "rename_collection",
                "description": "Rename an existing collection or subfolder in PostDove (and optionally update its description).",
                "inputSchema": {
                    "type": "object",
                    "required": ["folderId", "name"],
                    "additionalProperties": false,
                    "properties": {
                        "folderId": { "type": "string", "description": "Collection or folder ID from list_collections." },
                        "name": { "type": "string", "description": "New collection or folder name." },
                        "description": { "type": "string", "description": "Optional updated description." }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "duplicate_collection",
                "description": "Duplicate an existing collection or subfolder (including all nested subfolders, requests, and TestRail scenarios) in PostDove.",
                "inputSchema": {
                    "type": "object",
                    "required": ["folderId"],
                    "additionalProperties": false,
                    "properties": {
                        "folderId": { "type": "string", "description": "Collection or folder ID from list_collections." },
                        "name": { "type": "string", "description": "Optional custom name for the duplicated collection/folder." }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "move_collection",
                "description": "Move a collection or subfolder into another parent folder (or omit parentId to promote it to a top-level collection).",
                "inputSchema": {
                    "type": "object",
                    "required": ["folderId"],
                    "additionalProperties": false,
                    "properties": {
                        "folderId": { "type": "string", "description": "Collection or folder ID to move." },
                        "parentId": { "type": "string", "description": "Destination parent folder ID (omit or empty to move to root)." }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "delete_collection",
                "description": "Delete an existing collection or subfolder (and all nested subfolders, requests, and scenarios inside it) in PostDove.",
                "inputSchema": {
                    "type": "object",
                    "required": ["folderId"],
                    "additionalProperties": false,
                    "properties": {
                        "folderId": { "type": "string", "description": "Collection or folder ID from list_collections." }
                    }
                },
                "annotations": { "readOnlyHint": false, "destructiveHint": true }
            }),
            json!({
                "name": "create_request",
                "description": "Create a new saved request in a PostDove collection/folder.",
                "inputSchema": {
                    "type": "object",
                    "required": ["name", "url"],
                    "additionalProperties": false,
                    "properties": {
                        "name": { "type": "string" },
                        "url": { "type": "string" },
                        "method": { "type": "string", "default": "GET" },
                        "folderId": { "type": "string" },
                        "headers": { "type": "object", "additionalProperties": { "type": "string" } },
                        "bodyMode": { "type": "string", "enum": ["none", "json", "xml", "raw"] },
                        "body": { "type": "string" }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "update_request",
                "description": "Update an existing saved request in PostDove (name, method, url, folderId, headers, parameters, body, assertions, scripts).",
                "inputSchema": {
                    "type": "object",
                    "required": ["requestId"],
                    "additionalProperties": false,
                    "properties": {
                        "requestId": { "type": "string" },
                        "name": { "type": "string" },
                        "method": { "type": "string" },
                        "url": { "type": "string" },
                        "folderId": { "type": "string", "description": "Move request to another collection/folder ID." },
                        "headers": { "type": "object", "additionalProperties": { "type": "string" } },
                        "parameters": { "type": "object", "additionalProperties": { "type": "string" } },
                        "bodyMode": { "type": "string", "enum": ["none", "json", "xml", "raw"] },
                        "body": { "type": "string" },
                        "assertions": { "type": "array", "items": { "type": "object" } },
                        "preRequestScript": { "type": "string" },
                        "postRequestScript": { "type": "string" }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "duplicate_request",
                "description": "Duplicate an existing saved request into the same or another collection/folder.",
                "inputSchema": {
                    "type": "object",
                    "required": ["requestId"],
                    "additionalProperties": false,
                    "properties": {
                        "requestId": { "type": "string", "description": "Request ID from list_requests." },
                        "folderId": { "type": "string", "description": "Optional target collection/folder ID." },
                        "name": { "type": "string", "description": "Optional custom name for the copy." }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "delete_request",
                "description": "Delete a saved request from PostDove.",
                "inputSchema": {
                    "type": "object",
                    "required": ["requestId"],
                    "additionalProperties": false,
                    "properties": {
                        "requestId": { "type": "string", "description": "Request ID from list_requests." }
                    }
                },
                "annotations": { "readOnlyHint": false, "destructiveHint": true }
            }),
            json!({
                "name": "create_environment",
                "description": "Create a new environment in PostDove with optional initial variables.",
                "inputSchema": {
                    "type": "object",
                    "required": ["name"],
                    "additionalProperties": false,
                    "properties": {
                        "name": { "type": "string", "description": "Environment name (e.g. Staging, Production)." },
                        "description": { "type": "string", "description": "Optional description." },
                        "variables": { "type": "object", "additionalProperties": { "type": "string" }, "description": "Optional initial key-value variables." }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "update_environment",
                "description": "Rename an environment, update its description, or switch the active environment.",
                "inputSchema": {
                    "type": "object",
                    "required": ["environmentId"],
                    "additionalProperties": false,
                    "properties": {
                        "environmentId": { "type": "string", "description": "Environment ID from list_environments." },
                        "name": { "type": "string", "description": "New environment name." },
                        "description": { "type": "string", "description": "New description." },
                        "setActive": { "type": "boolean", "description": "Set this environment as active." }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "duplicate_environment",
                "description": "Duplicate an existing environment and all of its variables.",
                "inputSchema": {
                    "type": "object",
                    "required": ["environmentId"],
                    "additionalProperties": false,
                    "properties": {
                        "environmentId": { "type": "string", "description": "Environment ID from list_environments." },
                        "name": { "type": "string", "description": "Optional custom name for the duplicated environment." }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "delete_environment",
                "description": "Delete an environment from PostDove.",
                "inputSchema": {
                    "type": "object",
                    "required": ["environmentId"],
                    "additionalProperties": false,
                    "properties": {
                        "environmentId": { "type": "string", "description": "Environment ID to delete." }
                    }
                },
                "annotations": { "readOnlyHint": false, "destructiveHint": true }
            }),
            json!({
                "name": "set_environment_variable",
                "description": "Set or update a variable in the active or target environment.",
                "inputSchema": {
                    "type": "object",
                    "required": ["key", "value"],
                    "additionalProperties": false,
                    "properties": {
                        "key": { "type": "string" },
                        "value": { "type": "string" },
                        "environmentId": { "type": "string" },
                        "isSecret": { "type": "boolean", "default": false }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "delete_environment_variable",
                "description": "Delete a variable by key from the active or target environment.",
                "inputSchema": {
                    "type": "object",
                    "required": ["key"],
                    "additionalProperties": false,
                    "properties": {
                        "key": { "type": "string", "description": "Variable key to delete." },
                        "environmentId": { "type": "string", "description": "Optional environment ID (defaults to active environment)." }
                    }
                },
                "annotations": { "readOnlyHint": false, "destructiveHint": true }
            }),
            json!({
                "name": "create_scenario",
                "description": "Create a TestRail-style test scenario (role, variables, expectedStatus, and optional QA sheet fields) in PostDove.",
                "inputSchema": {
                    "type": "object",
                    "required": ["name"],
                    "additionalProperties": false,
                    "properties": {
                        "name": { "type": "string", "description": "Scenario name (e.g. Admin Valid, Refactor Visual Check)." },
                        "role": { "type": "string", "description": "Optional role label (e.g. admin, staff, manager)." },
                        "folderId": { "type": "string", "description": "Optional collection/folder ID." },
                        "variables": { "type": "object", "additionalProperties": { "type": "string" } },
                        "expectedStatus": { "type": "integer", "description": "Optional expected HTTP status code." },
                        "testId": { "type": "string", "description": "Optional QA Test ID (e.g. L-P02)." },
                        "testedAt": { "type": "string", "description": "Optional test date/time." },
                        "platform": { "type": "string", "description": "Optional platform (e.g. InAct Web, API)." },
                        "category": { "type": "string", "description": "Optional context/type: Implementation, Optimization, Refactor, Bug Fix, Testing." },
                        "description": { "type": "string", "description": "Optional test steps / description." },
                        "expected": { "type": "string", "description": "Optional expected behavior." },
                        "result": { "type": "string", "enum": ["passed", "failed", "blocked", "retest", "untested", "Pass", "Fail"], "description": "Optional QA result status." },
                        "label": { "type": "string", "description": "Optional label (e.g. Positif, Negatif, Refactor)." },
                        "testNote": { "type": "string", "description": "Optional QA test note." },
                        "pic": { "type": "string", "description": "Optional PIC (person in charge)." },
                        "comment": { "type": "string", "description": "Optional comment." }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "update_scenario",
                "description": "Update an existing TestRail scenario (name, role, enabled, variables, expectedStatus, or QA sheet fields) in PostDove.",
                "inputSchema": {
                    "type": "object",
                    "required": ["scenarioId"],
                    "additionalProperties": false,
                    "properties": {
                        "scenarioId": { "type": "string", "description": "Target scenario ID from list_scenarios." },
                        "name": { "type": "string" },
                        "role": { "type": "string" },
                        "enabled": { "type": "boolean" },
                        "variables": { "type": "object", "additionalProperties": { "type": "string" } },
                        "expectedStatus": { "type": "integer" },
                        "testId": { "type": "string" },
                        "testedAt": { "type": "string" },
                        "platform": { "type": "string" },
                        "category": { "type": "string", "description": "Optional context/type: Implementation, Optimization, Refactor, Bug Fix, Testing." },
                        "description": { "type": "string" },
                        "expected": { "type": "string" },
                        "result": { "type": "string", "enum": ["passed", "failed", "blocked", "retest", "untested", "Pass", "Fail", ""] },
                        "label": { "type": "string" },
                        "testNote": { "type": "string" },
                        "pic": { "type": "string" },
                        "comment": { "type": "string" }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "delete_scenario",
                "description": "Delete a TestRail scenario from PostDove.",
                "inputSchema": {
                    "type": "object",
                    "required": ["scenarioId"],
                    "additionalProperties": false,
                    "properties": {
                        "scenarioId": { "type": "string", "description": "Scenario ID from list_scenarios." }
                    }
                },
                "annotations": { "readOnlyHint": false, "destructiveHint": true }
            }),
            json!({
                "name": "attach_scenario_image",
                "description": "Attach a screenshot image or recorded video (e.g. Playwright / Antigravity browser recording) to a TestRail scenario's Before or After slot in PostDove.",
                "inputSchema": {
                    "type": "object",
                    "required": ["scenarioId"],
                    "additionalProperties": false,
                    "properties": {
                        "scenarioId": { "type": "string", "description": "Target scenario ID from list_scenarios." },
                        "imagePath": { "type": "string", "description": "Local file path to PNG/JPG/WebP/GIF image (max 2 MiB) or WebM/MP4/OGG/MOV video recording (max 15 MiB)." },
                        "imageBase64": { "type": "string", "description": "Base64-encoded image/video or data:image/... / data:video/... URL if not using imagePath." },
                        "name": { "type": "string", "description": "Optional display filename for the attachment." },
                        "stage": { "type": "string", "enum": ["before", "after"], "default": "after", "description": "Slot for this media: 'before' or 'after' (replaces existing media in the same slot; max 2 per scenario)." },
                        "caption": { "type": "string", "description": "Optional short note/caption describing this Before or After media." }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "delete_scenario_image",
                "description": "Remove an attached Before or After screenshot from a TestRail scenario.",
                "inputSchema": {
                    "type": "object",
                    "required": ["scenarioId"],
                    "additionalProperties": false,
                    "properties": {
                        "scenarioId": { "type": "string", "description": "Target scenario ID from list_scenarios." },
                        "stage": { "type": "string", "enum": ["before", "after"], "description": "Remove the image in the 'before' or 'after' slot." },
                        "imageId": { "type": "string", "description": "Optional specific image ID to remove." }
                    }
                },
                "annotations": { "readOnlyHint": false, "destructiveHint": true }
            }),
            json!({
                "name": "attach_scenario_attachment",
                "description": "Attach a file (PDF, CSV, JSON, log, image, ZIP up to 5 MiB) or a URL link to a TestRail scenario's Attachments list.",
                "inputSchema": {
                    "type": "object",
                    "required": ["scenarioId"],
                    "additionalProperties": false,
                    "properties": {
                        "scenarioId": { "type": "string", "description": "Target scenario ID from list_scenarios." },
                        "filePath": { "type": "string", "description": "Local file path to upload (max 5 MiB)." },
                        "url": { "type": "string", "description": "External link URL (e.g. Google Drive, Loom, issue tracker) if not uploading a file." },
                        "name": { "type": "string", "description": "Optional display filename or link label." }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "delete_scenario_attachment",
                "description": "Remove a file or link attachment from a TestRail scenario.",
                "inputSchema": {
                    "type": "object",
                    "required": ["scenarioId", "attachmentId"],
                    "additionalProperties": false,
                    "properties": {
                        "scenarioId": { "type": "string", "description": "Target scenario ID from list_scenarios." },
                        "attachmentId": { "type": "string", "description": "Attachment ID to remove." }
                    }
                },
                "annotations": { "readOnlyHint": false, "destructiveHint": true }
            }),
            json!({
                "name": "create_test_case",
                "description": "Create a TestRail test case (title, priority, preconditions, expectedResult, linked requestId).",
                "inputSchema": {
                    "type": "object",
                    "required": ["title"],
                    "additionalProperties": false,
                    "properties": {
                        "title": { "type": "string" },
                        "sectionId": { "type": "string", "description": "Collection/folder section ID." },
                        "priority": { "type": "string", "enum": ["low", "medium", "high", "critical"], "default": "medium" },
                        "requestId": { "type": "string", "description": "Optional linked request ID." },
                        "preconditions": { "type": "string" },
                        "expectedResult": { "type": "string" }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "update_test_case",
                "description": "Update an existing TestRail test case.",
                "inputSchema": {
                    "type": "object",
                    "required": ["testCaseId"],
                    "additionalProperties": false,
                    "properties": {
                        "testCaseId": { "type": "string" },
                        "title": { "type": "string" },
                        "sectionId": { "type": "string" },
                        "priority": { "type": "string", "enum": ["low", "medium", "high", "critical"] },
                        "requestId": { "type": "string" },
                        "preconditions": { "type": "string" },
                        "expectedResult": { "type": "string" }
                    }
                },
                "annotations": { "readOnlyHint": false }
            }),
            json!({
                "name": "delete_test_case",
                "description": "Delete a TestRail test case.",
                "inputSchema": {
                    "type": "object",
                    "required": ["testCaseId"],
                    "additionalProperties": false,
                    "properties": {
                        "testCaseId": { "type": "string" }
                    }
                },
                "annotations": { "readOnlyHint": false, "destructiveHint": true }
            }),
        ]);
    tools
        .into_iter()
        .filter(|t| {
            t["name"]
                .as_str()
                .is_none_or(|name| !disabled_tools.iter().any(|d| d == name))
        })
        .collect()
}

struct HttpRequest {
    method: String,
    target: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_request<S: AsyncRead + Unpin>(stream: &mut S) -> Result<Option<HttpRequest>, String> {
    let mut buf = Vec::with_capacity(2048);
    let mut temp = [0u8; 2048];
    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err("HTTP headers exceed maximum limit.".into());
        }
        let n = stream.read(&mut temp).await.map_err(|e| e.to_string())?;
        if n == 0 {
            if buf.is_empty() {
                return Ok(None);
            }
            return Err("Unexpected EOF while reading HTTP headers.".into());
        }
        buf.extend_from_slice(&temp[..n]);
    };

    let head_text = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| "HTTP headers must be valid UTF-8.".to_owned())?;
    let mut lines = head_text.split("\r\n");
    let request_line = lines.next().ok_or("Missing HTTP request line.")?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or("Missing HTTP method.")?
        .to_ascii_uppercase();
    let target = parts.next().ok_or("Missing HTTP target.")?.to_owned();

    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
        }
    }

    let mut body = buf[header_end + 4..].to_vec();
    let is_chunked = headers
        .get("transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));

    if is_chunked {
        while decode_chunked(&body)?.is_none() {
            if body.len() >= MAX_BODY_BYTES {
                return Err("Chunked request body exceeds maximum size.".into());
            }
            let n = stream.read(&mut temp).await.map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("Unexpected EOF in chunked request body.".into());
            }
            body.extend_from_slice(&temp[..n]);
        }
        body = decode_chunked(&body)?.unwrap_or_default();
    } else if let Some(len_str) = headers.get("content-length") {
        let content_len: usize = len_str
            .parse()
            .map_err(|_| "Invalid Content-Length header.".to_owned())?;
        if content_len > MAX_BODY_BYTES {
            return Err("Request body exceeds 4 MiB limit.".into());
        }
        while body.len() < content_len {
            let n = stream.read(&mut temp).await.map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("Unexpected EOF before Content-Length satisfied.".into());
            }
            body.extend_from_slice(&temp[..n]);
        }
        body.truncate(content_len);
    }

    Ok(Some(HttpRequest {
        method,
        target,
        headers,
        body,
    }))
}

fn decode_chunked(raw: &[u8]) -> Result<Option<Vec<u8>>, String> {
    let mut out = Vec::new();
    let mut pos = 0;
    loop {
        let Some(line_rel) = raw[pos..].windows(2).position(|w| w == b"\r\n") else {
            return Ok(None);
        };
        let size_line = std::str::from_utf8(&raw[pos..pos + line_rel])
            .map_err(|_| "Invalid chunk size encoding.")?
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let size = usize::from_str_radix(size_line, 16)
            .map_err(|_| "Invalid hex chunk size.".to_owned())?;
        pos += line_rel + 2;
        if size == 0 {
            if raw.len() < pos + 2 {
                return Ok(None);
            }
            return Ok(Some(out));
        }
        if out.len() + size > MAX_BODY_BYTES {
            return Err("Chunked payload exceeds 4 MiB limit.".into());
        }
        if raw.len() < pos + size + 2 {
            return Ok(None);
        }
        out.extend_from_slice(&raw[pos..pos + size]);
        if &raw[pos + size..pos + size + 2] != b"\r\n" {
            return Err("Malformed chunk delimiter.".into());
        }
        pos += size + 2;
    }
}

async fn write_http_json(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    extra_headers: &[(&str, &str)],
    body: &Value,
) -> Result<(), String> {
    let bytes = serde_json::to_vec(body).map_err(|e| e.to_string())?;
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        bytes.len()
    );
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    stream
        .write_all(head.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    stream.write_all(&bytes).await.map_err(|e| e.to_string())?;
    stream.flush().await.map_err(|e| e.to_string())
}

async fn write_empty(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    extra_headers: &[(&str, &str)],
) -> Result<(), String> {
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Length: 0\r\nConnection: close\r\n"
    );
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    stream
        .write_all(head.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    stream.flush().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn mcp_status(mcp: State<'_, Arc<Mcp>>) -> Result<McpStatus, String> {
    Ok(mcp.status().await)
}

#[tauri::command]
pub async fn mcp_start(mcp: State<'_, Arc<Mcp>>) -> Result<McpStatus, String> {
    mcp.start().await
}

#[tauri::command]
pub async fn mcp_stop(mcp: State<'_, Arc<Mcp>>) -> Result<McpStatus, String> {
    Ok(mcp.stop().await)
}

#[tauri::command]
pub async fn mcp_update_config(
    mcp: State<'_, Arc<Mcp>>,
    patch: McpConfigPatch,
) -> Result<McpStatus, String> {
    mcp.update_config(patch).await
}

#[tauri::command]
pub async fn mcp_regenerate_token(mcp: State<'_, Arc<Mcp>>) -> Result<McpStatus, String> {
    mcp.regenerate_token().await
}

#[tauri::command]
pub fn mcp_sync_workspace(
    mcp: State<'_, Arc<Mcp>>,
    snapshot: WorkspaceSnapshot,
) -> Result<(), String> {
    mcp.set_workspace(snapshot);
    Ok(())
}

#[tauri::command]
pub async fn mcp_clear_logs(mcp: State<'_, Arc<Mcp>>) -> Result<McpStatus, String> {
    Ok(mcp.clear_logs().await)
}

#[tauri::command]
pub async fn mcp_self_test(mcp: State<'_, Arc<Mcp>>) -> Result<McpSelfTestResult, String> {
    mcp.self_test().await
}

#[cfg(test)]
mod iso_tests {
    use super::iso_from_ms;

    #[test]
    fn formats_epoch_milliseconds_as_rfc3339() {
        assert_eq!(iso_from_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_from_ms(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso_from_ms(1_797_617_806_104), "2026-12-18T18:16:46.104Z");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[tokio::test]
    async fn mcp_http_auth_tools_and_saved_request_execution() {
        let dir = tempfile::tempdir().unwrap();
        let mcp = Mcp::load(dir.path().to_path_buf(), Sandbox::default()).unwrap();

        // Start a mock target API server to prove send_saved_request executes real HTTP requests.
        let mock_target = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let target_port = mock_target.local_addr().unwrap().port();
        let target_thread = std::thread::spawn(move || {
            let (mut sock, _) = mock_target.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).unwrap();
            let raw = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            assert!(raw.starts_with("get /items?filter=ok http/1.1"));
            assert!(raw.contains("authorization: bearer super_secret_val"));
            sock.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 13\r\nConnection: close\r\n\r\n{\"count\": 42}",
            )
            .unwrap();
        });

        mcp.set_workspace(WorkspaceSnapshot {
            folders: vec![json!({"id": "f1", "name": "Demo API", "description": "Test"})],
            requests: vec![json!({
                "id": "r1",
                "folderId": "f1",
                "name": "Get Items",
                "method": "GET",
                "url": "{{baseUrl}}/items",
                "params": [{"id": "p1", "key": "filter", "value": "ok", "enabled": true}],
                "headers": [],
                "auth": {"type": "bearer", "bearerToken": "{{apiToken}}"},
                "bodyMode": "none",
                "bodyContent": ""
            })],
            environments: vec![json!({
                "id": "env1",
                "name": "Dev",
                "variables": [
                    {"id": "v1", "key": "baseUrl", "currentValue": format!("http://127.0.0.1:{target_port}"), "enabled": true, "isSecret": false},
                    {"id": "v2", "key": "apiToken", "currentValue": "super_secret_val", "enabled": true, "isSecret": true}
                ]
            })],
            active_env_id: "env1".into(),
            active_request_id: Some("r1".into()),
            test_scenarios: vec![],
            test_cases: vec![],
        });

        let status = mcp.start_on_port(Some(0)).await.unwrap();
        assert!(status.running);
        let endpoint = status.endpoint_url.clone().unwrap();
        let health = status.health_url.clone().unwrap();
        let sse_url = status.sse_url.clone().unwrap();
        let port = status.port.unwrap();
        let token = status.token.clone();

        let client = reqwest::Client::new();

        // Health check succeeds without leaking workspace data.
        let health_res: Value = client.get(&health).send().await.unwrap().json().await.unwrap();
        assert_eq!(health_res["ok"], true);
        assert_eq!(health_res["port"], port);

        // Unauthorized request returns 401.
        let unauth = client
            .post(&endpoint)
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status().as_u16(), 401);

        // Disallowed Origin returns 403.
        let bad_origin = client
            .post(&endpoint)
            .header("Origin", "https://evil.example")
            .bearer_auth(&token)
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_origin.status().as_u16(), 403);

        // Self-test performs initialize + tools/list with auth.
        let self_test = mcp.self_test().await.unwrap();
        assert!(self_test.ok);
        assert_eq!(self_test.tool_count, 8);

        // list_environments masks secret variables by default.
        let env_call = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {"name": "list_environments", "arguments": {}}
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(
            env_call["result"]["structuredContent"]["environments"][0]["variables"][1]["value"],
            "********"
        );

        // send_saved_request resolves {{baseUrl}} and {{apiToken}} and hits mock server.
        let exec_call = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {"name": "send_saved_request", "arguments": {"requestId": "r1"}}
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(exec_call["result"]["isError"], false, "exec_call={exec_call}");
        assert_eq!(exec_call["result"]["structuredContent"]["status"], 200);
        assert!(
            exec_call["result"]["structuredContent"]["body"]
                .as_str()
                .unwrap()
                .contains("42")
        );
        target_thread.join().unwrap();

        // create_collection & rename_collection rejected when allow_write = false.
        let deny_collection = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 112,
                "method": "tools/call",
                "params": {
                    "name": "create_collection",
                    "arguments": {"name": "Blocked Collection"}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(deny_collection["result"]["isError"], true);

        let deny_rename = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 113,
                "method": "tools/call",
                "params": {
                    "name": "rename_collection",
                    "arguments": {"folderId": "f1", "name": "Blocked Rename"}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(deny_rename["result"]["isError"], true);

        // create_request rejected when allow_write = false, then succeeds when enabled.
        let deny_write = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 12,
                "method": "tools/call",
                "params": {
                    "name": "create_request",
                    "arguments": {"name": "Created", "url": "https://example.com"}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(deny_write["result"]["isError"], true);

        mcp.update_config(McpConfigPatch {
            port: None,
            auto_start: None,
            auto_fallback_port: None,
            require_auth: None,
            allow_write: Some(true),
            mask_secrets: None,
            disabled_tools: None,
        })
        .await
        .unwrap();

        let ok_write = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 13,
                "method": "tools/call",
                "params": {
                    "name": "create_request",
                    "arguments": {"name": "Created", "url": "https://example.com", "folderId": "f1"}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(ok_write["result"]["isError"], false);
        assert_eq!(mcp.workspace.read().unwrap().requests.len(), 2);

        // create_collection creates root collection and nested subfolder, then validates errors.
        let created_col = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 131,
                "method": "tools/call",
                "params": {
                    "name": "create_collection",
                    "arguments": {"name": "Orders API", "description": "Orders endpoints"}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(created_col["result"]["isError"], false, "created_col={created_col}");
        let col_id = created_col["result"]["structuredContent"]["collection"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(col_id.starts_with("col_"));
        assert_eq!(
            created_col["result"]["structuredContent"]["collection"]["collectionProfiles"]["active"],
            "Local"
        );

        let created_sub = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 132,
                "method": "tools/call",
                "params": {
                    "name": "create_collection",
                    "arguments": {"name": "v1", "parentId": col_id}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(created_sub["result"]["isError"], false, "created_sub={created_sub}");
        let sub_id = created_sub["result"]["structuredContent"]["collection"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(sub_id.starts_with("folder_"));
        assert_eq!(
            created_sub["result"]["structuredContent"]["collection"]["desktopParent"],
            col_id
        );
        assert_eq!(mcp.workspace.read().unwrap().folders.len(), 3);

        let dup_sub = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 133,
                "method": "tools/call",
                "params": {
                    "name": "create_collection",
                    "arguments": {"name": "v1", "parentId": col_id}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(dup_sub["result"]["isError"], true);

        let bad_parent = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 134,
                "method": "tools/call",
                "params": {
                    "name": "create_collection",
                    "arguments": {"name": "Orphan", "parentId": "missing_parent"}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(bad_parent["result"]["isError"], true);

        // rename_collection renames root collection & subfolder and validates errors.
        let renamed_col = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 135,
                "method": "tools/call",
                "params": {
                    "name": "rename_collection",
                    "arguments": {"folderId": col_id, "name": "Orders API v2", "description": "Updated"}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(renamed_col["result"]["isError"], false, "renamed_col={renamed_col}");
        assert_eq!(
            renamed_col["result"]["structuredContent"]["collection"]["name"],
            "Orders API v2"
        );
        assert_eq!(
            renamed_col["result"]["structuredContent"]["collection"]["description"],
            "Updated"
        );

        let renamed_sub = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 136,
                "method": "tools/call",
                "params": {
                    "name": "rename_collection",
                    "arguments": {"folderId": sub_id, "name": "v2"}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(renamed_sub["result"]["isError"], false, "renamed_sub={renamed_sub}");
        assert_eq!(
            renamed_sub["result"]["structuredContent"]["collection"]["name"],
            "v2"
        );

        let bad_sub_slash = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 137,
                "method": "tools/call",
                "params": {
                    "name": "rename_collection",
                    "arguments": {"folderId": sub_id, "name": "v2/bad"}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(bad_sub_slash["result"]["isError"], true);

        let missing_rename = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 138,
                "method": "tools/call",
                "params": {
                    "name": "rename_collection",
                    "arguments": {"folderId": "missing_col", "name": "Nope"}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(missing_rename["result"]["isError"], true);

        // create_scenario & list_scenarios work when allow_write = true.
        let created_scn = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 139,
                "method": "tools/call",
                "params": {
                    "name": "create_scenario",
                    "arguments": {
                        "name": "Admin Login",
                        "role": "admin",
                        "folderId": col_id,
                        "variables": {"email": "admin@demo.com", "password": "secret"},
                        "expectedStatus": 200
                    }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(created_scn["result"]["isError"], false, "created_scn={created_scn}");
        assert_eq!(
            created_scn["result"]["structuredContent"]["scenario"]["role"],
            "admin"
        );

        let listed_scn = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 140,
                "method": "tools/call",
                "params": {
                    "name": "list_scenarios",
                    "arguments": {"folderId": col_id}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(listed_scn["result"]["isError"], false);
        assert_eq!(listed_scn["result"]["structuredContent"]["count"], 1);

        let scn_id = created_scn["result"]["structuredContent"]["scenario"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let ss_path = dir.path().join("login-failed.png");
        std::fs::write(&ss_path, b"\x89PNG\r\n\x1a\nfake_png_bytes").unwrap();
        let attached_ss = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 141,
                "method": "tools/call",
                "params": {
                    "name": "attach_scenario_image",
                    "arguments": {
                        "scenarioId": scn_id,
                        "imagePath": ss_path.to_string_lossy().to_string(),
                        "name": "login-failed.png",
                        "stage": "after"
                    }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(attached_ss["result"]["isError"], false, "attached_ss={attached_ss}");
        assert_eq!(attached_ss["result"]["structuredContent"]["imageCount"], 1);
        assert!(
            mcp.workspace.read().unwrap().test_scenarios[0]["evidenceImages"][0]["dataUrl"]
                .as_str()
                .unwrap()
                .starts_with("data:image/png;base64,")
        );

        // Attach 'before' twice: first adds before (total 2), second replaces before (still 2, ordered [before, after]).
        for (req_id, fname) in [(131, "before-1.png"), (132, "before-2.png")] {
            let res = client
                .post(&endpoint)
                .bearer_auth(&token)
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": "tools/call",
                    "params": {
                        "name": "attach_scenario_image",
                        "arguments": {
                            "scenarioId": scn_id,
                            "imagePath": ss_path.to_string_lossy().to_string(),
                            "name": fname,
                            "stage": "before"
                        }
                    }
                }))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            assert_eq!(res["result"]["isError"], false, "before attach={res}");
            assert_eq!(res["result"]["structuredContent"]["imageCount"], 2);
        }
        {
            let guard = mcp.workspace.read().unwrap();
            let imgs = guard.test_scenarios[0]["evidenceImages"].as_array().unwrap();
            assert_eq!(imgs.len(), 2);
            assert_eq!(imgs[0]["stage"], "before");
            assert_eq!(imgs[0]["name"], "before-2.png");
            assert_eq!(imgs[1]["stage"], "after");
            assert_eq!(imgs[1]["name"], "login-failed.png");
        }

        // Attach a .webm video recording to 'after' slot (replaces after image, still 2 total).
        let vid_path = ss_path.with_file_name("after-flow.webm");
        std::fs::write(&vid_path, [0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81]).unwrap();
        let attached_vid = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1325,
                "method": "tools/call",
                "params": {
                    "name": "attach_scenario_image",
                    "arguments": {
                        "scenarioId": scn_id,
                        "imagePath": vid_path.to_string_lossy().to_string(),
                        "name": "after-flow.webm",
                        "stage": "after",
                        "caption": "Recorded E2E login flow"
                    }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(attached_vid["result"]["isError"], false, "attached_vid={attached_vid}");
        assert_eq!(attached_vid["result"]["structuredContent"]["imageCount"], 2);
        {
            let guard = mcp.workspace.read().unwrap();
            let imgs = guard.test_scenarios[0]["evidenceImages"].as_array().unwrap();
            assert_eq!(imgs[1]["mediaType"], "video");
            assert_eq!(imgs[1]["caption"], "Recorded E2E login flow");
            assert!(imgs[1]["dataUrl"].as_str().unwrap().starts_with("data:video/webm;base64,"));
        }

        // update_scenario (QA sheet fields + variables)
        let updated_scn = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 133,
                "method": "tools/call",
                "params": {
                    "name": "update_scenario",
                    "arguments": {
                        "scenarioId": scn_id,
                        "testId": "L-P01",
                        "platform": "InAct Web",
                        "category": "Optimasi",
                        "result": "Pass",
                        "label": "Positif"
                    }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(updated_scn["result"]["isError"], false, "updated_scn={updated_scn}");
        assert_eq!(updated_scn["result"]["structuredContent"]["scenario"]["testId"], "L-P01");
        assert_eq!(updated_scn["result"]["structuredContent"]["scenario"]["category"], "Optimasi");
        assert_eq!(updated_scn["result"]["structuredContent"]["scenario"]["result"], "passed");

        // attach_scenario_attachment (URL link) + delete_scenario_attachment
        let att_res = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1331,
                "method": "tools/call",
                "params": {
                    "name": "attach_scenario_attachment",
                    "arguments": {
                        "scenarioId": scn_id,
                        "url": "https://drive.google.com/file/d/demo",
                        "name": "QA Recording"
                    }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(att_res["result"]["isError"], false, "att_res={att_res}");
        assert_eq!(att_res["result"]["structuredContent"]["attachmentCount"], 1);
        let att_id = att_res["result"]["structuredContent"]["attachment"]["id"]
            .as_str()
            .unwrap()
            .to_owned();

        let del_att = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1332,
                "method": "tools/call",
                "params": {
                    "name": "delete_scenario_attachment",
                    "arguments": {
                        "scenarioId": scn_id,
                        "attachmentId": att_id
                    }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(del_att["result"]["isError"], false, "del_att={del_att}");
        assert_eq!(del_att["result"]["structuredContent"]["remainingCount"], 0);

        // delete_scenario_image (remove 'before' slot)
        let del_img = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 134,
                "method": "tools/call",
                "params": {
                    "name": "delete_scenario_image",
                    "arguments": {
                        "scenarioId": scn_id,
                        "stage": "before"
                    }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(del_img["result"]["isError"], false, "del_img={del_img}");
        assert_eq!(del_img["result"]["structuredContent"]["remainingCount"], 1);

        // delete_scenario
        let del_scn = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 135,
                "method": "tools/call",
                "params": {
                    "name": "delete_scenario",
                    "arguments": { "scenarioId": scn_id }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(del_scn["result"]["isError"], false, "del_scn={del_scn}");
        assert!(mcp.workspace.read().unwrap().test_scenarios.is_empty());

        // create_environment + delete_environment_variable
        let created_env = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 136,
                "method": "tools/call",
                "params": {
                    "name": "create_environment",
                    "arguments": {
                        "name": "Staging",
                        "variables": { "baseUrl": "https://staging.example.com", "tempKey": "123" }
                    }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(created_env["result"]["isError"], false, "created_env={created_env}");
        let new_env_id = created_env["result"]["structuredContent"]["environment"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let del_env_var = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 137,
                "method": "tools/call",
                "params": {
                    "name": "delete_environment_variable",
                    "arguments": { "environmentId": new_env_id, "key": "tempKey" }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(del_env_var["result"]["isError"], false, "del_env_var={del_env_var}");

        // delete_request + delete_collection (cascading child folders & requests)
        let temp_col = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 138,
                "method": "tools/call",
                "params": {
                    "name": "create_collection",
                    "arguments": { "name": "TempToDelete" }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let temp_col_id = temp_col["result"]["structuredContent"]["collection"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let temp_sub = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 139,
                "method": "tools/call",
                "params": {
                    "name": "create_collection",
                    "arguments": { "name": "NestedChild", "parentId": temp_col_id }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let temp_sub_id = temp_sub["result"]["structuredContent"]["collection"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let temp_req = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 140,
                "method": "tools/call",
                "params": {
                    "name": "create_request",
                    "arguments": { "name": "TempReq", "url": "https://example.com", "folderId": temp_sub_id }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let temp_req_id = temp_req["result"]["structuredContent"]["request"]["id"]
            .as_str()
            .unwrap()
            .to_owned();

        // duplicate_request
        let dup_req = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1421,
                "method": "tools/call",
                "params": {
                    "name": "duplicate_request",
                    "arguments": { "requestId": temp_req_id, "name": "TempReq Copy" }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(dup_req["result"]["isError"], false, "dup_req={dup_req}");
        assert_eq!(dup_req["result"]["structuredContent"]["request"]["name"], "TempReq Copy");

        // move_collection (promote subfolder to root)
        let moved_col = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1422,
                "method": "tools/call",
                "params": {
                    "name": "move_collection",
                    "arguments": { "folderId": temp_sub_id }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(moved_col["result"]["isError"], false, "moved_col={moved_col}");
        assert!(moved_col["result"]["structuredContent"]["collection"].get("desktopParent").is_none());

        // Move back inside temp_col_id so duplicate_collection still sees 2 folders
        let moved_back = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1423,
                "method": "tools/call",
                "params": {
                    "name": "move_collection",
                    "arguments": { "folderId": temp_sub_id, "parentId": temp_col_id }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(moved_back["result"]["isError"], false, "moved_back={moved_back}");

        // update_environment, duplicate_environment, delete_environment
        let upd_env = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 14241,
                "method": "tools/call",
                "params": {
                    "name": "update_environment",
                    "arguments": { "environmentId": new_env_id, "name": "Staging v2", "setActive": true }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(upd_env["result"]["isError"], false, "upd_env={upd_env}");
        assert_eq!(upd_env["result"]["structuredContent"]["environment"]["name"], "Staging v2");

        let dup_env = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 14242,
                "method": "tools/call",
                "params": {
                    "name": "duplicate_environment",
                    "arguments": { "environmentId": new_env_id }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(dup_env["result"]["isError"], false, "dup_env={dup_env}");
        let dup_env_id = dup_env["result"]["structuredContent"]["environment"]["id"]
            .as_str()
            .unwrap()
            .to_owned();

        let del_env = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 14243,
                "method": "tools/call",
                "params": {
                    "name": "delete_environment",
                    "arguments": { "environmentId": dup_env_id }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(del_env["result"]["isError"], false, "del_env={del_env}");

        // Test Cases CRUD (create_test_case, list_test_cases, update_test_case, delete_test_case)
        let created_tc = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 14244,
                "method": "tools/call",
                "params": {
                    "name": "create_test_case",
                    "arguments": {
                        "title": "Verify 200 OK",
                        "sectionId": temp_col_id,
                        "priority": "high",
                        "expectedResult": "Status 200"
                    }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(created_tc["result"]["isError"], false, "created_tc={created_tc}");
        let tc_id = created_tc["result"]["structuredContent"]["testCase"]["id"]
            .as_str()
            .unwrap()
            .to_owned();

        let listed_tc = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 14245,
                "method": "tools/call",
                "params": {
                    "name": "list_test_cases",
                    "arguments": { "sectionId": temp_col_id }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(listed_tc["result"]["structuredContent"]["count"], 1);

        let updated_tc = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 14246,
                "method": "tools/call",
                "params": {
                    "name": "update_test_case",
                    "arguments": { "testCaseId": tc_id, "priority": "critical" }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(updated_tc["result"]["structuredContent"]["testCase"]["priority"], "critical");

        let del_tc = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 14247,
                "method": "tools/call",
                "params": {
                    "name": "delete_test_case",
                    "arguments": { "testCaseId": tc_id }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(del_tc["result"]["isError"], false, "del_tc={del_tc}");

        let del_req = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 142,
                "method": "tools/call",
                "params": {
                    "name": "delete_request",
                    "arguments": { "requestId": temp_req_id }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(del_req["result"]["isError"], false, "del_req={del_req}");

        // duplicate_collection clones nested subfolders
        let dup_col = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1425,
                "method": "tools/call",
                "params": {
                    "name": "duplicate_collection",
                    "arguments": { "folderId": temp_col_id }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(dup_col["result"]["isError"], false, "dup_col={dup_col}");
        assert_eq!(dup_col["result"]["structuredContent"]["clonedFolderCount"], 2);
        assert_eq!(dup_col["result"]["structuredContent"]["collection"]["name"], "TempToDelete (Copy)");

        let del_col = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 143,
                "method": "tools/call",
                "params": {
                    "name": "delete_collection",
                    "arguments": { "folderId": temp_col_id }
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(del_col["result"]["isError"], false, "del_col={del_col}");
        assert_eq!(
            del_col["result"]["structuredContent"]["deletedFolderIds"]
                .as_array()
                .unwrap()
                .len(),
            2
        );

        // Per-tool toggle: disable send_http_request individually while keeping others active.
        let toggled = mcp
            .update_config(McpConfigPatch {
                port: None,
                auto_start: None,
                auto_fallback_port: None,
                require_auth: None,
                allow_write: None,
                mask_secrets: None,
                disabled_tools: Some(vec!["send_http_request".into()]),
            })
            .await
            .unwrap();
        assert_eq!(toggled.disabled_tools, vec!["send_http_request".to_string()]);
        assert!(toggled.allow_write);

        let after_toggle_test = mcp.self_test().await.unwrap();
        assert_eq!(after_toggle_test.tool_count, 32);

        let disabled_call = client
            .post(&endpoint)
            .bearer_auth(&token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 14,
                "method": "tools/call",
                "params": {
                    "name": "send_http_request",
                    "arguments": {"url": "https://example.com"}
                }
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(disabled_call["result"]["isError"], true);

        // Legacy SSE handshake emits endpoint event and delivers JSON-RPC reply.
        let mut sse_res = client
            .get(&sse_url)
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(sse_res.status().as_u16(), 200);
        let first_chunk = sse_res.chunk().await.unwrap().unwrap();
        let first_text = String::from_utf8_lossy(&first_chunk);
        let msg_path = first_text
            .lines()
            .find_map(|l| l.strip_prefix("data: "))
            .unwrap()
            .trim()
            .to_owned();
        let msg_res = client
            .post(format!("http://127.0.0.1:{port}{msg_path}"))
            .bearer_auth(&token)
            .json(&json!({"jsonrpc": "2.0", "id": 99, "method": "ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(msg_res.status().as_u16(), 202);
        let second_chunk = sse_res.chunk().await.unwrap().unwrap();
        let second_text = String::from_utf8_lossy(&second_chunk);
        assert!(second_text.contains(r#""id":99"#));

        drop(sse_res);
        let stopped = mcp.stop().await;
        assert!(!stopped.running);
    }
}
