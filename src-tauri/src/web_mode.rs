use postdove::studio::{Sandbox, StudioRequest};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    net::{Ipv4Addr, Ipv6Addr, SocketAddrV4, SocketAddrV6, TcpListener as StdTcpListener},
    path::{Path, PathBuf},
    sync::{
        Arc, RwLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, State};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Mutex, Semaphore, broadcast, watch},
    task::JoinHandle,
    time::timeout,
};

pub const DEFAULT_WEB_MODE_PORT: u16 = 46340;
const FALLBACK_PORT_SPAN: u16 = 20;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 24 * 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct WebModeConfig {
    #[serde(default)]
    enabled: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebModeStatus {
    pub enabled: bool,
    pub port: Option<u16>,
    pub url: Option<String>,
    pub bind_address: &'static str,
}

impl WebModeStatus {
    fn inactive() -> Self {
        Self {
            enabled: false,
            port: None,
            url: None,
            bind_address: "127.0.0.1",
        }
    }

    fn active(port: u16) -> Self {
        Self {
            enabled: true,
            port: Some(port),
            url: Some(format!("http://localhost:{port}")),
            bind_address: "127.0.0.1",
        }
    }
}

struct RunningWebMode {
    port: u16,
    shutdown_tx: watch::Sender<bool>,
    tasks: Vec<JoinHandle<()>>,
}

pub struct WebModeManager {
    config_path: PathBuf,
    sandbox: Sandbox,
    app: RwLock<Option<AppHandle>>,
    workspace: RwLock<Option<Value>>,
    version: AtomicU64,
    events: broadcast::Sender<u64>,
    running: Mutex<Option<RunningWebMode>>,
    config: Mutex<WebModeConfig>,
    permits: Arc<Semaphore>,
    /// Random secret created each time Web Mode starts. Every data route needs it,
    /// so other local programs or users cannot read or replace the workspace.
    token: RwLock<Option<String>>,
}

/// Compare secrets without stopping at the first differing byte.
fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter().zip(right).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

/// The token a request presents: `X-PostDove-Token` header, or `?token=` (EventSource
/// cannot set headers).
fn presented_token(req: &HttpRequest) -> Option<String> {
    if let Some(value) = req.headers.get("x-postdove-token") {
        return Some(value.trim().to_owned());
    }
    // Tokens are URL-safe base64, so no percent-decoding is needed.
    let query = req.target.split_once('?')?.1;
    query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(key, _)| *key == "token")
        .map(|(_, value)| value.to_owned())
}

impl WebModeManager {
    pub fn load(config_path: PathBuf, sandbox: Sandbox) -> Arc<Self> {
        let config = std::fs::read(&config_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<WebModeConfig>(&bytes).ok())
            .unwrap_or_default();
        let (events, _) = broadcast::channel(64);
        Arc::new(Self {
            config_path,
            sandbox,
            app: RwLock::new(None),
            workspace: RwLock::new(None),
            // Starts at the current time so a browser tab left open across a restart
            // never mistakes the new run's events for old ones.
            version: AtomicU64::new(
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0),
            ),
            events,
            running: Mutex::new(None),
            config: Mutex::new(config),
            permits: Arc::new(Semaphore::new(64)),
            token: RwLock::new(None),
        })
    }

    pub fn attach_app(&self, app: AppHandle) {
        if let Ok(mut guard) = self.app.write() {
            *guard = Some(app);
        }
    }

    pub async fn persisted_enabled(&self) -> bool {
        self.config.lock().await.enabled
    }

    async fn save_enabled(&self, enabled: bool) {
        let mut cfg = self.config.lock().await;
        cfg.enabled = enabled;
        let _ = crate::write_json(&self.config_path, &*cfg);
    }

    pub async fn status(&self) -> WebModeStatus {
        let guard = self.running.lock().await;
        match guard.as_ref() {
            Some(active) => WebModeStatus::active(active.port),
            None => WebModeStatus::inactive(),
        }
    }

    pub fn sync_workspace(&self, workspace: Option<Value>) -> u64 {
        if let Ok(mut guard) = self.workspace.write() {
            *guard = workspace;
        }
        let next_version = self.version.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = self.events.send(next_version);
        next_version
    }

    pub async fn start(self: &Arc<Self>) -> Result<WebModeStatus, String> {
        let preferred_port = std::env::var("POSTDOVE_WEB_MODE_PORT")
            .ok()
            .and_then(|value| value.parse::<u16>().ok())
            .filter(|port| *port > 0)
            .unwrap_or(DEFAULT_WEB_MODE_PORT);
        self.start_on_port(preferred_port).await
    }

    pub async fn start_on_port(self: &Arc<Self>, preferred_port: u16) -> Result<WebModeStatus, String> {
        let mut guard = self.running.lock().await;
        if let Some(active) = guard.as_ref() {
            return Ok(WebModeStatus::active(active.port));
        }

        let (v4_std, v6_std, port) = bind_loopback_listeners(preferred_port)
            .map_err(|error| format!("Gagal menjalankan Web Mode lokal: {error}"))?;

        let v4_listener = TcpListener::from_std(v4_std)
            .map_err(|error| format!("Gagal menginisialisasi listener lokal: {error}"))?;
        let v6_listener = v6_std.and_then(|listener| TcpListener::from_std(listener).ok());

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let mut tasks = Vec::new();

        tasks.push(spawn_accept_loop(
            Arc::clone(self),
            v4_listener,
            port,
            shutdown_rx.clone(),
        ));

        if let Some(v6_listener) = v6_listener {
            tasks.push(spawn_accept_loop(
                Arc::clone(self),
                v6_listener,
                port,
                shutdown_rx,
            ));
        }

        if let Ok(mut token) = self.token.write() {
            *token = Some(crate::online::random_token()?);
        }
        *guard = Some(RunningWebMode {
            port,
            shutdown_tx,
            tasks,
        });
        Ok(WebModeStatus::active(port))
    }

    pub async fn stop(&self) -> WebModeStatus {
        let active = {
            let mut guard = self.running.lock().await;
            guard.take()
        };
        if let Ok(mut token) = self.token.write() {
            *token = None;
        }
        if let Some(active) = active {
            let _ = active.shutdown_tx.send(true);
            for mut task in active.tasks {
                if timeout(Duration::from_millis(300), &mut task).await.is_err() {
                    task.abort();
                }
            }
        }
        WebModeStatus::inactive()
    }

    fn emit_workspace_updated(&self, version: u64, workspace: &Value) {
        if let Ok(guard) = self.app.read()
            && let Some(app) = guard.as_ref()
        {
            let _ = app.emit(
                "web-mode://workspace-updated",
                json!({
                    "version": version,
                    "workspace": workspace,
                }),
            );
        }
    }

    fn load_asset(&self, path: &str) -> Option<(Vec<u8>, Option<String>)> {
        if let Ok(guard) = self.app.read()
            && let Some(app) = guard.as_ref()
            && let Some(asset) = app.asset_resolver().get(path.to_owned())
        {
            return Some((asset.bytes.to_vec(), Some(asset.mime_type)));
        }
        // Fallback for `tauri dev` / tests where frontend assets live on disk in `dist/`.
        let candidate = Path::new("dist").join(path);
        if candidate.is_file()
            && let Ok(bytes) = std::fs::read(&candidate)
        {
            return Some((bytes, None));
        }
        let parent_candidate = Path::new("..").join("dist").join(path);
        if parent_candidate.is_file()
            && let Ok(bytes) = std::fs::read(&parent_candidate)
        {
            return Some((bytes, None));
        }
        None
    }
}

fn spawn_accept_loop(
    manager: Arc<WebModeManager>,
    listener: TcpListener,
    port: u16,
    mut shutdown_rx: watch::Receiver<bool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                accepted = listener.accept() => {
                    let Ok((stream, peer)) = accepted else {
                        continue;
                    };
                    if !peer.ip().is_loopback() {
                        drop(stream);
                        continue;
                    }
                    let Ok(permit) = Arc::clone(&manager.permits).try_acquire_owned() else {
                        drop(stream);
                        continue;
                    };
                    let mgr = Arc::clone(&manager);
                    let conn_shutdown = shutdown_rx.clone();
                    tokio::spawn(async move {
                        let _permit = permit;
                        let _ = handle_connection(mgr, stream, port, conn_shutdown).await;
                    });
                }
            }
        }
    })
}

fn bind_loopback_listeners(
    preferred_port: u16,
) -> Result<(StdTcpListener, Option<StdTcpListener>, u16), String> {
    if preferred_port == 0 {
        let v4 = StdTcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))
            .map_err(|e| e.to_string())?;
        v4.set_nonblocking(true).map_err(|e| e.to_string())?;
        let port = v4.local_addr().map_err(|e| e.to_string())?.port();
        let v6 = StdTcpListener::bind(SocketAddrV6::new(Ipv6Addr::LOCALHOST, port, 0, 0))
            .ok()
            .and_then(|l| {
                l.set_nonblocking(true).ok()?;
                Some(l)
            });
        return Ok((v4, v6, port));
    }

    let mut last_err = String::new();
    for offset in 0..=FALLBACK_PORT_SPAN {
        let Some(candidate) = preferred_port.checked_add(offset) else {
            break;
        };
        match StdTcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, candidate)) {
            Ok(v4) => {
                v4.set_nonblocking(true).map_err(|e| e.to_string())?;
                let v6 =
                    StdTcpListener::bind(SocketAddrV6::new(Ipv6Addr::LOCALHOST, candidate, 0, 0))
                        .ok()
                        .and_then(|l| {
                            l.set_nonblocking(true).ok()?;
                            Some(l)
                        });
                return Ok((v4, v6, candidate));
            }
            Err(err) => {
                last_err = err.to_string();
            }
        }
    }
    Err(format!(
        "Tidak ada port loopback tersedia mulai {preferred_port} ({last_err})"
    ))
}

struct HttpRequest {
    method: String,
    target: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_request<S: AsyncRead + Unpin>(
    stream: &mut S,
) -> Result<Option<HttpRequest>, String> {
    let mut buf = Vec::with_capacity(2048);
    let mut temp = [0u8; 2048];
    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err("HTTP headers exceed limit.".into());
        }
        let n = timeout(IO_TIMEOUT, stream.read(&mut temp))
            .await
            .map_err(|_| "Timed out reading request headers.".to_owned())?
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&temp[..n]);
    };

    let head = std::str::from_utf8(&buf[..header_end]).map_err(|_| "Invalid UTF-8 headers.")?;
    let mut lines = head.split("\r\n");
    let request_line = lines.next().ok_or("Empty HTTP request line.")?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or("Missing HTTP method.")?.to_owned();
    let target = parts.next().ok_or("Missing HTTP target.")?.to_owned();

    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((name, val)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), val.trim().to_owned());
        }
    }

    let content_len = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    if content_len > MAX_BODY_BYTES {
        return Err("Request body exceeds 24 MiB limit.".into());
    }

    let body_start = header_end + 4;
    let mut body = buf[body_start..].to_vec();
    while body.len() < content_len {
        let remaining = content_len - body.len();
        let to_read = remaining.min(temp.len());
        let n = timeout(IO_TIMEOUT, stream.read(&mut temp[..to_read]))
            .await
            .map_err(|_| "Timed out reading request body.".to_owned())?
            .map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&temp[..n]);
    }
    body.truncate(content_len);

    Ok(Some(HttpRequest {
        method,
        target,
        headers,
        body,
    }))
}

pub fn is_allowed_loopback_host(host: &str, port: u16) -> bool {
    let trimmed = host.trim().to_ascii_lowercase();
    let expected = [
        format!("localhost:{port}"),
        format!("127.0.0.1:{port}"),
        format!("[::1]:{port}"),
    ];
    if expected.iter().any(|allowed| trimmed == *allowed) {
        return true;
    }
    if port == 80 {
        return matches!(trimmed.as_str(), "localhost" | "127.0.0.1" | "[::1]");
    }
    false
}

pub fn is_allowed_loopback_origin(origin: &str, port: u16) -> bool {
    let trimmed = origin.trim().to_ascii_lowercase();
    let Some(rest) = trimmed.strip_prefix("http://") else {
        return false;
    };
    is_allowed_loopback_host(rest, port)
}

pub fn sanitize_asset_path(raw_path: &str) -> Option<String> {
    let without_query = raw_path.split('?').next().unwrap_or(raw_path);
    let trimmed = without_query.trim_start_matches('/');
    let path = if trimmed.is_empty() {
        "index.html"
    } else {
        trimmed
    };
    if path.contains("..") || path.contains('\\') || path.bytes().any(|b| b < 0x20) {
        return None;
    }
    Some(path.to_owned())
}

fn resolve_mime_type<'a>(path: &str, hinted: Option<&'a str>) -> &'a str {
    if let Some(ext) = Path::new(path).extension().and_then(|e| e.to_str()) {
        match ext.to_ascii_lowercase().as_str() {
            "html" | "htm" => return "text/html; charset=utf-8",
            "js" | "mjs" => return "application/javascript; charset=utf-8",
            "css" => return "text/css; charset=utf-8",
            "json" => return "application/json; charset=utf-8",
            "svg" => return "image/svg+xml",
            "png" => return "image/png",
            "jpg" | "jpeg" => return "image/jpeg",
            "ico" => return "image/x-icon",
            "woff2" => return "font/woff2",
            "woff" => return "font/woff",
            "ttf" => return "font/ttf",
            "wasm" => return "application/wasm",
            _ => {}
        }
    }
    hinted.unwrap_or("application/octet-stream")
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
    head_only: bool,
) -> Result<(), String> {
    let mut header_str = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        header_str.push_str(&format!("{k}: {v}\r\n"));
    }
    header_str.push_str("\r\n");

    stream
        .write_all(header_str.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    if !head_only && !body.is_empty() {
        stream.write_all(body).await.map_err(|e| e.to_string())?;
    }
    let _ = stream.flush().await;
    Ok(())
}

async fn write_json_response(stream: &mut TcpStream, status: u16, reason: &str, payload: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    write_http_response(
        stream,
        status,
        reason,
        "application/json; charset=utf-8",
        &[("Cache-Control", "no-store")],
        &bytes,
        false,
    )
    .await
}

async fn handle_sse(
    manager: Arc<WebModeManager>,
    mut stream: TcpStream,
    mut shutdown_rx: watch::Receiver<bool>,
) -> Result<(), String> {
    let headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nX-Content-Type-Options: nosniff\r\n\r\n";
    stream
        .write_all(headers.as_bytes())
        .await
        .map_err(|e| e.to_string())?;

    let mut rx = manager.events.subscribe();
    let initial_version = manager.version.load(Ordering::SeqCst);
    let initial_ready = manager.workspace.read().map(|g| g.is_some()).unwrap_or(false);
    let init_evt = format!(
        "event: ready\ndata: {}\n\n",
        json!({ "version": initial_version, "ready": initial_ready })
    );
    stream
        .write_all(init_evt.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    let _ = stream.flush().await;

    let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
    heartbeat.tick().await;

    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            _ = heartbeat.tick() => {
                if stream.write_all(b": ping\n\n").await.is_err() {
                    break;
                }
                let _ = stream.flush().await;
            }
            msg = rx.recv() => {
                match msg {
                    Ok(version) => {
                        let ready = manager.workspace.read().map(|g| g.is_some()).unwrap_or(false);
                        let chunk = format!(
                            "event: workspace\ndata: {}\n\n",
                            json!({ "version": version, "ready": ready })
                        );
                        if stream.write_all(chunk.as_bytes()).await.is_err() {
                            break;
                        }
                        let _ = stream.flush().await;
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let version = manager.version.load(Ordering::SeqCst);
                        let ready = manager.workspace.read().map(|g| g.is_some()).unwrap_or(false);
                        let chunk = format!(
                            "event: workspace\ndata: {}\n\n",
                            json!({ "version": version, "ready": ready })
                        );
                        if stream.write_all(chunk.as_bytes()).await.is_err() {
                            break;
                        }
                        let _ = stream.flush().await;
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
    Ok(())
}

async fn handle_connection(
    manager: Arc<WebModeManager>,
    mut stream: TcpStream,
    port: u16,
    shutdown_rx: watch::Receiver<bool>,
) -> Result<(), String> {
    let Some(req) = read_http_request(&mut stream).await? else {
        return Ok(());
    };

    let Some(host) = req.headers.get("host") else {
        return write_json_response(
            &mut stream,
            403,
            "Forbidden",
            &json!({ "error": "Missing Host header." }),
        )
        .await;
    };
    if !is_allowed_loopback_host(host, port) {
        return write_json_response(
            &mut stream,
            403,
            "Forbidden",
            &json!({ "error": "Disallowed Host header." }),
        )
        .await;
    }

    if let Some(origin) = req.headers.get("origin")
        && !is_allowed_loopback_origin(origin, port)
    {
        return write_json_response(
            &mut stream,
            403,
            "Forbidden",
            &json!({ "error": "Disallowed Origin header." }),
        )
        .await;
    }

    let path = req.target.split('?').next().unwrap_or(&req.target);

    // Everything except the page itself and the status probe needs the session token.
    if path.starts_with("/api/web-mode/") && path != "/api/web-mode/status" {
        let expected = manager.token.read().ok().and_then(|guard| guard.clone());
        let authorized = match (expected, presented_token(&req)) {
            (Some(expected), Some(given)) => constant_time_eq(expected.as_bytes(), given.as_bytes()),
            _ => false,
        };
        if !authorized {
            return write_json_response(
                &mut stream,
                401,
                "Unauthorized",
                &json!({ "error": "Open Web Mode from PostDove Desktop to get access." }),
            )
            .await;
        }
    }

    match (req.method.as_str(), path) {
        ("GET", "/api/web-mode/status") => {
            let ready = manager.workspace.read().map(|g| g.is_some()).unwrap_or(false);
            let version = manager.version.load(Ordering::SeqCst);
            write_json_response(
                &mut stream,
                200,
                "OK",
                &json!({
                    "mirror": true,
                    "ready": ready,
                    "version": version,
                    "port": port,
                    "authRequired": true
                }),
            )
            .await
        }
        ("GET", "/api/web-mode/workspace") => {
            let workspace = manager.workspace.read().ok().and_then(|g| g.clone());
            let version = manager.version.load(Ordering::SeqCst);
            write_json_response(
                &mut stream,
                200,
                "OK",
                &json!({
                    "ready": workspace.is_some(),
                    "version": version,
                    "workspace": workspace
                }),
            )
            .await
        }
        ("POST", "/api/web-mode/workspace") => {
            let parsed: Value = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(_) => {
                    return write_json_response(
                        &mut stream,
                        400,
                        "Bad Request",
                        &json!({ "error": "Invalid JSON body." }),
                    )
                    .await;
                }
            };
            let Some(workspace) = parsed.get("workspace").cloned() else {
                return write_json_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    &json!({ "error": "Missing workspace field." }),
                )
                .await;
            };
            if !workspace["folders"].is_array()
                || !workspace["requests"].is_array()
                || !workspace["environments"].is_array()
                || !workspace["history"].is_array()
            {
                return write_json_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    &json!({ "error": "Invalid workspace structure." }),
                )
                .await;
            }
            let version = manager.sync_workspace(Some(workspace.clone()));
            manager.emit_workspace_updated(version, &workspace);
            write_json_response(
                &mut stream,
                200,
                "OK",
                &json!({ "ok": true, "version": version }),
            )
            .await
        }
        ("POST", "/api/web-mode/execute") => {
            let studio_req: StudioRequest = match serde_json::from_slice(&req.body) {
                Ok(r) => r,
                Err(err) => {
                    return write_json_response(
                        &mut stream,
                        400,
                        "Bad Request",
                        &json!({ "error": format!("Invalid execute payload: {err}") }),
                    )
                    .await;
                }
            };
            // A browser tab has no business reading local files by path: uploads
            // from disk are a desktop-only feature.
            let reads_local_file = studio_req
                .binary_file
                .as_deref()
                .is_some_and(|path| !path.trim().is_empty())
                || studio_req.multipart.as_deref().is_some_and(|fields| {
                    fields.iter().any(|field| field.field_type.eq_ignore_ascii_case("file"))
                });
            if reads_local_file {
                return write_json_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    &json!({ "error": "File uploads from disk are only available in the PostDove desktop app." }),
                )
                .await;
            }
            match manager.sandbox.execute(studio_req).await {
                Ok(resp) => {
                    let val = serde_json::to_value(resp).unwrap_or_else(|_| json!({}));
                    write_json_response(&mut stream, 200, "OK", &val).await
                }
                Err(err) => {
                    write_json_response(&mut stream, 400, "Bad Request", &json!({ "error": err }))
                        .await
                }
            }
        }
        ("GET", "/api/web-mode/events") => handle_sse(manager, stream, shutdown_rx).await,
        ("GET" | "HEAD", _) => {
            let head_only = req.method == "HEAD";
            let Some(asset_path) = sanitize_asset_path(path) else {
                return write_http_response(
                    &mut stream,
                    404,
                    "Not Found",
                    "text/plain; charset=utf-8",
                    &[],
                    b"Not Found",
                    head_only,
                )
                .await;
            };

            let loaded = manager.load_asset(&asset_path).or_else(|| {
                if !asset_path.contains('.') {
                    manager.load_asset("index.html")
                } else {
                    None
                }
            });

            let Some((bytes, hinted_mime)) = loaded else {
                return write_http_response(
                    &mut stream,
                    404,
                    "Not Found",
                    "text/plain; charset=utf-8",
                    &[],
                    b"Not Found",
                    head_only,
                )
                .await;
            };

            let resolved_path = if asset_path.contains('.') {
                asset_path.as_str()
            } else {
                "index.html"
            };
            let mime = resolve_mime_type(resolved_path, hinted_mime.as_deref());
            let cache = if resolved_path == "index.html" {
                "no-cache"
            } else {
                "public, max-age=31536000, immutable"
            };

            write_http_response(
                &mut stream,
                200,
                "OK",
                mime,
                &[("Cache-Control", cache)],
                &bytes,
                head_only,
            )
            .await
        }
        _ => {
            write_json_response(
                &mut stream,
                405,
                "Method Not Allowed",
                &json!({ "error": "Method not allowed." }),
            )
            .await
        }
    }
}

fn parse_bool_flag(raw: &str) -> Option<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

pub fn should_autostart_web_mode(
    persisted: bool,
    env_override: Option<&str>,
    has_cli_flag: bool,
) -> bool {
    if let Some(value) = env_override.and_then(parse_bool_flag) {
        return value;
    }
    has_cli_flag || persisted
}

#[tauri::command]
pub async fn get_web_mode_status(
    state: State<'_, Arc<WebModeManager>>,
) -> Result<WebModeStatus, String> {
    Ok(state.status().await)
}

#[tauri::command]
pub async fn set_web_mode(
    state: State<'_, Arc<WebModeManager>>,
    enabled: bool,
) -> Result<WebModeStatus, String> {
    if enabled {
        let status = state.start().await?;
        state.save_enabled(true).await;
        Ok(status)
    } else {
        let status = state.stop().await;
        state.save_enabled(false).await;
        Ok(status)
    }
}

#[tauri::command]
pub async fn open_web_mode_url(state: State<'_, Arc<WebModeManager>>) -> Result<(), String> {
    let status = state.status().await;
    let Some(url) = status.url else {
        return Err("Web Mode belum diaktifkan.".to_owned());
    };
    // The token travels in the URL fragment: it is never sent to any server or logged.
    let token = state.token.read().ok().and_then(|guard| guard.clone());
    let url = match token {
        Some(token) => format!("{url}/#t={token}"),
        None => url,
    };
    open::that_detached(&url).map_err(|error| format!("Gagal membuka browser: {error}"))
}

#[tauri::command]
pub fn web_mode_sync_workspace(
    state: State<'_, Arc<WebModeManager>>,
    workspace: Option<Value>,
) -> u64 {
    state.sync_workspace(workspace)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn autostart_web_mode_respects_env_cli_and_persisted_state() {
        assert!(!should_autostart_web_mode(false, None, false));
        assert!(should_autostart_web_mode(true, None, false));
        assert!(should_autostart_web_mode(false, None, true));
        assert!(should_autostart_web_mode(false, Some("1"), false));
        assert!(should_autostart_web_mode(false, Some("true"), false));
        assert!(!should_autostart_web_mode(true, Some("0"), true));
        assert!(!should_autostart_web_mode(true, Some("false"), true));
        assert!(should_autostart_web_mode(true, Some("invalid"), false));
    }

    #[test]
    fn loopback_host_and_origin_validation_blocks_external_origins() {
        assert!(is_allowed_loopback_host("localhost:46340", 46340));
        assert!(is_allowed_loopback_host("127.0.0.1:46340", 46340));
        assert!(is_allowed_loopback_host("[::1]:46340", 46340));
        assert!(!is_allowed_loopback_host("evil.example:46340", 46340));
        assert!(!is_allowed_loopback_host("localhost:9999", 46340));

        assert!(is_allowed_loopback_origin("http://localhost:46340", 46340));
        assert!(is_allowed_loopback_origin("http://127.0.0.1:46340", 46340));
        assert!(!is_allowed_loopback_origin("https://evil.example", 46340));
    }

    #[test]
    fn sanitize_asset_path_rejects_traversal() {
        assert_eq!(sanitize_asset_path("/").as_deref(), Some("index.html"));
        assert_eq!(
            sanitize_asset_path("/assets/index.js?v=1").as_deref(),
            Some("assets/index.js")
        );
        assert_eq!(sanitize_asset_path("/../secret.txt"), None);
        assert_eq!(sanitize_asset_path("/foo\\bar"), None);
    }

    #[tokio::test]
    async fn web_mode_mirror_status_workspace_sync_and_execute_work() {
        let dir = tempfile::tempdir().unwrap();
        let manager = WebModeManager::load(dir.path().join("web-mode.json"), Sandbox::default());
        let status = manager.start_on_port(0).await.unwrap();
        assert!(status.enabled);
        let port = status.port.unwrap();
        let base = format!("http://127.0.0.1:{port}");
        let client = reqwest::Client::new();
        let token = manager.token.read().unwrap().clone().expect("token exists while running");

        // Initially not ready before Desktop syncs a workspace.
        let s0: Value = client
            .get(format!("{base}/api/web-mode/status"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(s0["mirror"], true);
        assert_eq!(s0["ready"], false);
        assert_eq!(s0["authRequired"], true);

        // Data routes refuse requests without the session token (or with a wrong one).
        for route in ["workspace", "events"] {
            let denied = client.get(format!("{base}/api/web-mode/{route}")).send().await.unwrap();
            assert_eq!(denied.status().as_u16(), 401, "{route} must need a token");
        }
        let wrong = client
            .get(format!("{base}/api/web-mode/workspace"))
            .header("X-PostDove-Token", "not-the-token")
            .send()
            .await
            .unwrap();
        assert_eq!(wrong.status().as_u16(), 401);
        let denied_post = client
            .post(format!("{base}/api/web-mode/execute"))
            .json(&json!({ "method": "GET", "url": "/api/sandbox/transactions" }))
            .send()
            .await
            .unwrap();
        assert_eq!(denied_post.status().as_u16(), 401);

        // Cross-origin request is rejected with 403.
        let bad_origin = client
            .get(format!("{base}/api/web-mode/status"))
            .header("Origin", "https://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(bad_origin.status().as_u16(), 403);

        // Desktop syncs workspace -> browser sees ready=true and workspace payload.
        let sample_ws = json!({
            "folders": [{"id": "col_1", "name": "Demo", "description": ""}],
            "requests": [],
            "environments": [],
            "activeEnvId": "",
            "history": []
        });
        let v1 = manager.sync_workspace(Some(sample_ws.clone()));
        assert!(v1 > 1_000_000_000_000, "versions start at the current time in ms");

        let ws_res: Value = client
            .get(format!("{base}/api/web-mode/workspace"))
            .header("X-PostDove-Token", &token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ws_res["ready"], true);
        assert_eq!(ws_res["version"], v1);
        assert_eq!(ws_res["workspace"]["folders"][0]["name"], "Demo");

        // Browser pushes updated workspace -> version increments.
        let updated_ws = json!({
            "folders": [{"id": "col_1", "name": "Updated From Web", "description": ""}],
            "requests": [],
            "environments": [],
            "activeEnvId": "",
            "history": []
        });
        let push_res: Value = client
            .post(format!("{base}/api/web-mode/workspace"))
            .header("X-PostDove-Token", &token)
            .json(&json!({ "workspace": updated_ws }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(push_res["ok"], true);
        assert_eq!(push_res["version"], v1 + 1);

        // Execute sandbox request through desktop engine (zero CORS).
        let exec_res: Value = client
            .post(format!("{base}/api/web-mode/execute"))
            .header("X-PostDove-Token", &token)
            .json(&json!({
                "method": "GET",
                "url": "/api/sandbox/transactions",
                "headers": {},
                "body": ""
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(exec_res["status"], 200);

        // A browser tab cannot make the desktop read local files by path.
        let file_read = client
            .post(format!("{base}/api/web-mode/execute"))
            .header("X-PostDove-Token", &token)
            .json(&json!({
                "method": "POST",
                "url": "http://127.0.0.1:9/",
                "headers": {},
                "body": "",
                "binaryFile": "C:\\Windows\\win.ini"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(file_read.status().as_u16(), 400);

        // Stop shuts down cleanly.
        let stopped = manager.stop().await;
        assert!(!stopped.enabled);
    }
}
