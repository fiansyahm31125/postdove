use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Response, Url};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    net::Ipv4Addr,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, State};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::Mutex,
    time::timeout,
};

pub(crate) const MAX_BYTES: usize = 750_000;

pub(crate) fn client() -> Result<Client, String> {
    Client::builder()
        .user_agent("PostDove")
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|_| "Could not start the HTTPS client.".into())
}

pub(crate) fn drive_client() -> Result<Client, String> {
    Client::builder()
        .user_agent("PostDove")
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|_| "Could not start the HTTPS client.".into())
}

pub(crate) async fn read_body(mut response: Response, limit: usize) -> Result<Vec<u8>, String> {
    if !response.status().is_success() {
        let code = response.status().as_u16();
        let mut err_bytes = Vec::new();
        while let Ok(Some(chunk)) = response.chunk().await {
            let remaining = 4096usize.saturating_sub(err_bytes.len());
            if remaining == 0 {
                break;
            }
            err_bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        }
        if let Ok(json_err) = serde_json::from_slice::<Value>(&err_bytes) {
            if let Some(msg) = json_err["error"]["message"]
                .as_str()
                .map(str::trim)
                .filter(|m| !m.is_empty())
            {
                let short = if msg.len() > 220 { &msg[..220] } else { msg };
                return Err(format!("HTTP {code}: {short}"));
            }
        }
        if let Ok(raw_text) = std::str::from_utf8(&err_bytes) {
            let trimmed = raw_text.trim();
            if !trimmed.is_empty() && !trimmed.starts_with('<') {
                let short = if trimmed.len() > 160 { &trimmed[..160] } else { trimmed };
                return Err(format!("HTTP {code}: {short}"));
            }
        }
        return Err(format!("The service returned HTTP {code}."));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|err| {
        if err.is_timeout() {
            "The HTTPS request timed out while reading the response.".to_owned()
        } else {
            format!("Could not read the HTTPS response ({err}).")
        }
    })? {
        if chunk.len() > limit.saturating_sub(bytes.len()) {
            return Err("The response is too large.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub(crate) async fn read_json<T: DeserializeOwned>(
    response: Response,
    limit: usize,
) -> Result<T, String> {
    let bytes = read_body(response, limit).await?;
    serde_json::from_slice(&bytes).map_err(|_| "The service returned invalid JSON.".into())
}

pub(crate) fn online_config(value: &Value) -> serde_json::Map<String, Value> {
    let mut safe = serde_json::Map::new();
    for field in ["headers", "params", "formBody", "assertions"] {
        if let Some(rows) = value[field].as_array() {
            let columns: &[&str] = if field == "assertions" {
                &["id", "source", "property", "operator", "expected"]
            } else {
                &["id", "key", "value", "description"]
            };
            let items: Vec<_> = rows
                .iter()
                .filter_map(|row| {
                    let mut item = serde_json::Map::new();
                    for &column in columns {
                        item.insert(column.into(), json!(row[column].as_str()?));
                    }
                    item.insert("enabled".into(), json!(row["enabled"].as_bool()?));
                    Some(Value::Object(item))
                })
                .collect();
            if items.len() == rows.len() {
                safe.insert(field.into(), json!(items));
            }
        }
    }
    let auth = &value["auth"];
    if matches!(
        auth["type"].as_str(),
        Some("none" | "bearer" | "apikey" | "basic")
    ) && matches!(auth["apiKeyIn"].as_str(), Some("header" | "query"))
    {
        let fields = [
            "type",
            "bearerToken",
            "apiKeyName",
            "apiKeyValue",
            "apiKeyIn",
            "basicUsername",
            "basicPassword",
        ];
        if fields.iter().all(|field| auth[*field].is_string()) {
            safe.insert(
                "auth".into(),
                Value::Object(
                    fields
                        .into_iter()
                        .map(|field| (field.to_owned(), auth[field].clone()))
                        .collect(),
                ),
            );
        }
    }
    if matches!(
        value["bodyMode"].as_str(),
        Some("none" | "json" | "raw" | "form")
    ) {
        safe.insert("bodyMode".into(), value["bodyMode"].clone());
    }
    if value["bodyContent"].is_string() {
        safe.insert("bodyContent".into(), value["bodyContent"].clone());
    }
    safe
}

pub(crate) fn extract_last_edit(source: &Value) -> Option<Value> {
    let nested = source.get("lastEdit");
    let email = source["onlineEditBy"]
        .as_str()
        .or_else(|| nested.and_then(|value| value["email"].as_str()))
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 254);
    let action = source["onlineEditAction"]
        .as_str()
        .or_else(|| nested.and_then(|value| value["action"].as_str()))
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 240);
    let updated_at = source["onlineEditAt"]
        .as_u64()
        .or_else(|| nested.and_then(|value| value["updatedAt"].as_u64()));
    let client_id = source["onlineEditClientId"]
        .as_str()
        .or_else(|| nested.and_then(|value| value["clientId"].as_str()))
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 80);
    if email.is_none() && action.is_none() && updated_at.is_none() && client_id.is_none() {
        return None;
    }
    let mut meta = serde_json::Map::new();
    if let Some(email) = email {
        meta.insert("email".into(), json!(email));
    }
    if let Some(action) = action {
        meta.insert("action".into(), json!(action));
    }
    if let Some(updated_at) = updated_at {
        meta.insert("updatedAt".into(), json!(updated_at));
    }
    if let Some(client_id) = client_id {
        meta.insert("clientId".into(), json!(client_id));
    }
    Some(Value::Object(meta))
}

pub(crate) fn decode_snapshot(bytes: &[u8]) -> Result<Value, String> {
    let mut snapshot: Value =
        serde_json::from_slice(bytes).map_err(|_| "Snapshot JSON is invalid.")?;
    if bytes.len() > MAX_BYTES
        || snapshot["format"] != "postdove-drive-v1"
        || snapshot["folders"].as_array().is_none_or(Vec::is_empty)
        || !snapshot["requests"].is_array()
    {
        return Err("The file is not a supported PostDove snapshot.".into());
    }
    for request in snapshot["requests"].as_array_mut().unwrap() {
        if !request.is_object() {
            continue;
        }
        let names = |field: &str| {
            request[field]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|name| json!({"key":name,"enabled":true}))
                .collect::<Vec<_>>()
        };
        let headers = names("headers");
        let parameters = names("parameters");
        request["headers"] = json!(headers);
        request["params"] = json!(parameters);
    }
    // Retain only explicitly saved Drive configuration, never legacy private fields.
    let mut public = crate::lan::public_snapshot(&snapshot, |_| true);
    if let Some(by) = snapshot["snapshotUpdatedBy"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 254)
    {
        public["snapshotUpdatedBy"] = json!(by);
    }
    if let Some(action) = snapshot["snapshotUpdatedAction"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 240)
    {
        public["snapshotUpdatedAction"] = json!(action);
    }
    if let Some(updated_at) = snapshot["snapshotUpdatedAt"].as_u64() {
        public["snapshotUpdatedAt"] = json!(updated_at);
    }
    if let Some(client_id) = snapshot["snapshotUpdatedClientId"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 80)
    {
        public["snapshotUpdatedClientId"] = json!(client_id);
    }
    for request in public["requests"].as_array_mut().into_iter().flatten() {
        if let Some(source) = snapshot["requests"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|source| {
                source["id"] == request["id"] && source["folderId"] == request["folderId"]
            })
        {
            let config = online_config(&source["onlineConfig"]);
            if !config.is_empty() {
                request["onlineConfig"] = Value::Object(config);
            }
            if let Some(last_edit) = extract_last_edit(source) {
                request["lastEdit"] = last_edit;
            }
        }
    }
    Ok(public)
}

#[derive(Default)]
pub struct GoogleLogin {
    signing_in: Mutex<()>,
    drive: Mutex<Option<DriveSession>>,
    profile: Mutex<Option<GoogleProfile>>,
}

struct DriveSession {
    token: String,
    refresh_token: Option<String>,
    expires: Instant,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAuthSession {
    profile: GoogleProfile,
    drive_refresh_token: Option<String>,
    firebase_uid: String,
    firebase_email: String,
    firebase_refresh_token: String,
}

fn auth_session_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("auth-session.json"))
}

fn save_persisted_session(app: &AppHandle, session: &PersistedAuthSession) {
    let Some(path) = auth_session_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(bytes) = serde_json::to_vec(session) {
        // Write then rename, so a crash mid-write never leaves a broken session file.
        let temp = path.with_extension("json.tmp");
        if std::fs::write(&temp, bytes).is_ok() && std::fs::rename(&temp, &path).is_err() {
            let _ = std::fs::remove_file(&temp);
        }
    }
}

fn load_persisted_session(app: &AppHandle) -> Option<PersistedAuthSession> {
    let path = auth_session_path(app)?;
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn clear_persisted_session(app: &AppHandle) {
    if let Some(path) = auth_session_path(app) {
        let _ = std::fs::remove_file(path);
    }
}

async fn refresh_google_drive_token(
    refresh_token: &str,
) -> Result<(String, Option<String>, u64), String> {
    let id = google_client_id()
        .ok_or("Google sign-in is not configured. Set POSTDOVE_GOOGLE_CLIENT_ID.")?;
    let secret = std::env::var("POSTDOVE_GOOGLE_CLIENT_SECRET")
        .ok()
        .or_else(|| option_env!("POSTDOVE_GOOGLE_CLIENT_SECRET").map(str::to_owned));
    let mut form = vec![
        ("client_id", id),
        ("grant_type", "refresh_token".into()),
        ("refresh_token", refresh_token.to_owned()),
    ];
    if let Some(secret) = secret {
        form.push(("client_secret", secret));
    }
    let response = client()?
        .post("https://oauth2.googleapis.com/token")
        .form(&form)
        .send()
        .await
        .map_err(|_| "Could not refresh the Google Drive session.")?;
    let token: Value = read_json(response, 32_000).await?;
    let access = token["access_token"]
        .as_str()
        .ok_or("Google did not return a refreshed Drive access token.")?
        .to_owned();
    let rotated = token["refresh_token"].as_str().map(str::to_owned);
    let expires_in = token["expires_in"].as_u64().unwrap_or(3600);
    Ok((access, rotated, expires_in))
}

impl GoogleLogin {
    pub(crate) async fn drive_token(&self) -> Result<String, String> {
        let refresh = {
            let guard = self.drive.lock().await;
            let Some(session) = guard.as_ref() else {
                return Err(
                    "Connect your Google Drive account first. Expired sessions can be reconnected."
                        .into(),
                );
            };
            if session.expires > Instant::now() {
                return Ok(session.token.clone());
            }
            session.refresh_token.clone()
        };

        let Some(rt) = refresh else {
            return Err(
                "Connect your Google Drive account first. Expired sessions can be reconnected."
                    .into(),
            );
        };
        let (access, rotated, expires_in) = refresh_google_drive_token(&rt).await?;
        let mut guard = self.drive.lock().await;
        *guard = Some(DriveSession {
            token: access.clone(),
            refresh_token: rotated.or(Some(rt)),
            expires: Instant::now() + Duration::from_secs(expires_in.clamp(1, 3600).saturating_sub(15)),
        });
        Ok(access)
    }

    pub(crate) async fn email(&self) -> Option<String> {
        self.profile
            .lock()
            .await
            .as_ref()
            .map(|profile| profile.email.clone())
    }
}

#[tauri::command]
pub async fn google_drive_connected(login: State<'_, GoogleLogin>) -> Result<bool, String> {
    Ok(login.drive_token().await.is_ok())
}

#[derive(Clone, Deserialize, Serialize)]
pub struct GoogleProfile {
    sub: String,
    name: Option<String>,
    email: String,
    email_verified: bool,
}

#[tauri::command]
pub async fn google_profile(
    login: State<'_, GoogleLogin>,
) -> Result<Option<GoogleProfile>, String> {
    Ok(login.profile.lock().await.clone())
}

#[tauri::command]
pub async fn google_logout(
    app: AppHandle,
    login: State<'_, GoogleLogin>,
    firebase: State<'_, crate::firebase::Firebase>,
) -> Result<(), String> {
    let _lock = login
        .signing_in
        .try_lock()
        .map_err(|_| "Wait for the current sign-in to finish.")?;
    let lan = app.state::<std::sync::Arc<crate::lan::Lan>>();
    lan.set_workspace(&json!({}))?;
    crate::lan::lan_host_stop(lan).await?;
    if let Some(web_mode) = app.try_state::<std::sync::Arc<crate::web_mode::WebModeManager>>() {
        web_mode.sync_workspace(None);
    }
    if let Some(mcp) = app.try_state::<std::sync::Arc<crate::mcp::Mcp>>() {
        mcp.set_workspace(crate::mcp::WorkspaceSnapshot::default());
    }
    if let Some(cache) = app.try_state::<crate::drive::DriveMediaCache>() {
        cache.clear().await;
    }
    *login.drive.lock().await = None;
    *login.profile.lock().await = None;
    firebase.clear().await;
    clear_persisted_session(&app);
    Ok(())
}

pub(crate) fn random_token() -> Result<String, String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| "Could not create a secure sign-in request.")?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub(crate) async fn loopback_request(socket: &mut TcpStream) -> Option<Url> {
    timeout(Duration::from_secs(2), async {
        let mut headers = Vec::new();
        let mut chunk = [0; 1024];
        while !headers.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
            let count = socket.read(&mut chunk).await.ok()?;
            if count == 0 || headers.len() + count > 8192 {
                return None;
            }
            headers.extend_from_slice(&chunk[..count]);
        }
        let line = std::str::from_utf8(&headers).ok()?.lines().next()?;
        let mut words = line.split_whitespace();
        if words.next()? != "GET" {
            return None;
        }
        let path = words.next()?;
        if !path.starts_with('/') || path.starts_with("//") {
            return None;
        }
        Url::parse(&format!("http://127.0.0.1{path}")).ok()
    })
    .await
    .ok()
    .flatten()
}

pub(crate) fn google_client_id() -> Option<String> {
    std::env::var("POSTDOVE_GOOGLE_CLIENT_ID")
        .ok()
        .or_else(|| option_env!("POSTDOVE_GOOGLE_CLIENT_ID").map(str::to_owned))
}

#[derive(Debug)]
struct GoogleCallback {
    code: String,
    picked_file_ids: Option<String>,
}

async fn callback(listener: TcpListener, expected_state: &str) -> Result<GoogleCallback, String> {
    loop {
        let (mut socket, _) = listener
            .accept()
            .await
            .map_err(|_| "Could not accept the sign-in callback.")?;
        let query = loopback_request(&mut socket).await.and_then(|url| {
            if url.path() != "/oauth/google" {
                return None;
            }
            let fields = url
                .query_pairs()
                .into_owned()
                .collect::<std::collections::HashMap<_, _>>();
            (fields.get("state").map(String::as_str) == Some(expected_state)).then_some(fields)
        });
        let (status, message) = if query.is_some() {
            ("200 OK", "Return to PostDove to see your sign-in result.")
        } else {
            (
                "400 Bad Request",
                "This is not the active PostDove sign-in callback.",
            )
        };
        let reply = format!(
            "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{message}",
            message.len()
        );
        let _ = timeout(Duration::from_secs(2), socket.write_all(reply.as_bytes())).await;
        if let Some(mut fields) = query {
            if let Some(err) = fields.remove("error") {
                let desc = fields
                    .remove("error_description")
                    .filter(|d| !d.trim().is_empty())
                    .unwrap_or(err);
                return Err(format!("Google authorization failed: {desc}"));
            }
            return Ok(GoogleCallback {
                code: fields
                    .remove("code")
                    .ok_or("Google authorization was cancelled or denied.")?,
                picked_file_ids: fields.remove("picked_file_ids"),
            });
        }
    }
}

async fn google_authorize(scope: &str, picker: Option<(&str, &str)>) -> Result<Value, String> {
    let config = |name, embedded| std::env::var(name).ok().or(embedded);
    let id = google_client_id()
        .ok_or("Google sign-in is not configured. Set POSTDOVE_GOOGLE_CLIENT_ID for a Google Desktop OAuth client.")?;
    let secret = config(
        "POSTDOVE_GOOGLE_CLIENT_SECRET",
        option_env!("POSTDOVE_GOOGLE_CLIENT_SECRET").map(str::to_owned),
    );
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|_| "Could not open the local sign-in callback.")?;
    let redirect = format!(
        "http://127.0.0.1:{}/oauth/google",
        listener
            .local_addr()
            .map_err(|error| error.to_string())?
            .port()
    );
    let state = random_token()?;
    let verifier = random_token()?;
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let mut url = Url::parse("https://accounts.google.com/o/oauth2/v2/auth").unwrap();
    url.query_pairs_mut().extend_pairs([
        ("client_id", id.as_str()),
        ("redirect_uri", &redirect),
        ("response_type", "code"),
        ("scope", scope),
        ("state", &state),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
        (
            "prompt",
            if picker.is_some() {
                "consent"
            } else {
                "select_account"
            },
        ),
    ]);
    if let Some((file_id, account)) = picker {
        url.query_pairs_mut().extend_pairs([
            ("trigger_onepick", "true"),
            ("file_ids", file_id),
            ("login_hint", account),
        ]);
    } else {
        url.query_pairs_mut().extend_pairs([("access_type", "offline")]);
    }
    open::that_detached(url.as_str())
        .map_err(|_| "Could not open the browser for Google sign-in.")?;
    let callback = timeout(Duration::from_secs(180), callback(listener, &state))
        .await
        .map_err(|_| "Google sign-in expired. Try again.")??;
    if let Some((file_id, _)) = picker {
        if !picked_ids_match(callback.picked_file_ids.as_deref(), file_id) {
            return Err("Select the file from this PostDove invitation in Google Picker.".into());
        }
    }
    let mut form = vec![
        ("client_id", id),
        ("redirect_uri", redirect),
        ("grant_type", "authorization_code".into()),
        ("code", callback.code),
        ("code_verifier", verifier),
    ];
    if let Some(secret) = secret {
        form.push(("client_secret", secret));
    }
    let response = client()?
        .post("https://oauth2.googleapis.com/token")
        .form(&form)
        .send()
        .await
        .map_err(|_| "Could not exchange the Google sign-in code.")?;
    read_json(response, 32_000).await
}

fn picked_ids_match(picked: Option<&str>, expected_id: &str) -> bool {
    picked.is_some_and(|raw| raw.split(',').any(|id| id.trim() == expected_id))
}

impl DriveSession {
    fn from_token(token: &Value, access: &str, fallback_refresh: Option<String>) -> Self {
        Self {
            token: access.to_owned(),
            refresh_token: token["refresh_token"]
                .as_str()
                .map(str::to_owned)
                .or(fallback_refresh),
            expires: Instant::now()
                + Duration::from_secs(
                    token["expires_in"]
                        .as_u64()
                        .unwrap_or(3600)
                        .clamp(1, 3600)
                        .saturating_sub(15),
                ),
        }
    }
}

#[tauri::command]
pub async fn drive_authorize_invitation(
    app: AppHandle,
    login: State<'_, GoogleLogin>,
    firebase: State<'_, crate::firebase::Firebase>,
    link: String,
) -> Result<(), String> {
    let _lock = login
        .signing_in
        .try_lock()
        .map_err(|_| "A Google authorization is already in progress.")?;
    let email = login
        .profile
        .lock()
        .await
        .as_ref()
        .map(|profile| profile.email.clone())
        .ok_or("Sign in to PostDove first.")?;
    let file_id = crate::drive::file_id(&link)?;
    let token = google_authorize(
        "https://www.googleapis.com/auth/drive.file",
        Some((&file_id, &email)),
    )
    .await?;
    let access = token["access_token"]
        .as_str()
        .ok_or("Google did not return a Drive access token.")?;
    let response = client()?
        .get("https://www.googleapis.com/drive/v3/about")
        .bearer_auth(access)
        .query(&[("fields", "user(emailAddress)")])
        .send()
        .await
        .map_err(|_| "Could not verify the Google Picker account.")?;
    let about: Value = read_json(response, 32_000).await?;
    if !about["user"]["emailAddress"]
        .as_str()
        .is_some_and(|account| account.eq_ignore_ascii_case(&email))
    {
        return Err("Use the same Google account you signed in to PostDove with.".into());
    }
    let existing_rt = login
        .drive
        .lock()
        .await
        .as_ref()
        .and_then(|s| s.refresh_token.clone());
    let new_session = DriveSession::from_token(&token, access, existing_rt);
    let next_rt = new_session.refresh_token.clone();
    *login.drive.lock().await = Some(new_session);
    if let (Some(profile), Some((fb_uid, fb_email, fb_rt))) = (
        login.profile.lock().await.clone(),
        firebase.export_session().await,
    ) {
        save_persisted_session(
            &app,
            &PersistedAuthSession {
                profile,
                drive_refresh_token: next_rt,
                firebase_uid: fb_uid,
                firebase_email: fb_email,
                firebase_refresh_token: fb_rt,
            },
        );
    }
    Ok(())
}

#[tauri::command]
pub async fn google_login(
    app: AppHandle,
    login: State<'_, GoogleLogin>,
    firebase: State<'_, crate::firebase::Firebase>,
    drive: Option<bool>,
) -> Result<GoogleProfile, String> {
    let _lock = login
        .signing_in
        .try_lock()
        .map_err(|_| "A Google sign-in is already in progress.")?;
    crate::firebase::ensure_configured()?;
    let needs_drive = drive.unwrap_or(false);
    let scope = if needs_drive {
        "openid email profile https://www.googleapis.com/auth/drive.file"
    } else {
        "openid email profile"
    };
    let token = google_authorize(scope, None).await?;
    let http = client()?;
    let access = token["access_token"]
        .as_str()
        .ok_or("Google did not return an access token.")?;
    let response = http
        .get("https://openidconnect.googleapis.com/v1/userinfo")
        .bearer_auth(access)
        .send()
        .await
        .map_err(|_| "Could not retrieve the Google profile.")?;
    let profile: GoogleProfile = read_json(response, 32_000).await?;
    if !profile.email_verified || profile.email.is_empty() || profile.sub.is_empty() {
        return Err("Google did not return a verified account.".into());
    }
    if needs_drive
        && !token["scope"]
            .as_str()
            .unwrap_or_default()
            .split_whitespace()
            .any(|scope| scope == "https://www.googleapis.com/auth/drive.file")
    {
        return Err(
            "Google Drive permission was declined. Connect again and allow access to app files."
                .into(),
        );
    }
    let reconnecting = needs_drive && login.profile.lock().await.is_some();
    firebase
        .authenticate(
            token["id_token"]
                .as_str()
                .ok_or("Google did not return an identity token.")?,
            &profile.email,
            reconnecting,
        )
        .await?;
    let existing_rt = login
        .drive
        .lock()
        .await
        .as_ref()
        .and_then(|s| s.refresh_token.clone());
    let drive_session = needs_drive.then(|| DriveSession::from_token(&token, access, existing_rt));
    let next_rt = drive_session.as_ref().and_then(|s| s.refresh_token.clone());
    *login.profile.lock().await = Some(profile.clone());
    *login.drive.lock().await = drive_session;
    if let Some((fb_uid, fb_email, fb_rt)) = firebase.export_session().await {
        save_persisted_session(
            &app,
            &PersistedAuthSession {
                profile: profile.clone(),
                drive_refresh_token: next_rt,
                firebase_uid: fb_uid,
                firebase_email: fb_email,
                firebase_refresh_token: fb_rt,
            },
        );
    }
    Ok(profile)
}

fn is_revoked_token_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("invalid_grant")
        || lower.contains("token_expired")
        || lower.contains("user_disabled")
        || lower.contains("user_not_found")
        || lower.contains("invalid_refresh_token")
        || lower.contains("missing_refresh_token")
        || lower.contains("project_number_mismatch")
}

#[tauri::command]
pub async fn google_restore_session(
    app: AppHandle,
    login: State<'_, GoogleLogin>,
    firebase: State<'_, crate::firebase::Firebase>,
) -> Result<Option<GoogleProfile>, String> {
    let Some(saved) = load_persisted_session(&app) else {
        return Ok(None);
    };
    let next_fb_rt = match firebase
        .restore_session(
            saved.firebase_uid.clone(),
            saved.firebase_email.clone(),
            saved.firebase_refresh_token.clone(),
        )
        .await
    {
        Ok(rt) => rt,
        Err(err) => {
            if is_revoked_token_error(&err) {
                clear_persisted_session(&app);
                return Ok(None);
            }
            return Err(err);
        }
    };

    let mut next_drive_rt = saved.drive_refresh_token.clone();
    if let Some(rt) = saved.drive_refresh_token.as_deref() {
        match refresh_google_drive_token(rt).await {
            Ok((access, rotated, expires_in)) => {
                let effective_rt = rotated.unwrap_or_else(|| rt.to_owned());
                next_drive_rt = Some(effective_rt.clone());
                *login.drive.lock().await = Some(DriveSession {
                    token: access,
                    refresh_token: Some(effective_rt),
                    expires: Instant::now()
                        + Duration::from_secs(expires_in.clamp(1, 3600).saturating_sub(15)),
                });
            }
            Err(err) if is_revoked_token_error(&err) => {
                next_drive_rt = None;
                *login.drive.lock().await = None;
            }
            Err(_) => {
                // Keep refresh_token in memory so next Drive call can retry when network recovers.
                *login.drive.lock().await = Some(DriveSession {
                    token: String::new(),
                    refresh_token: Some(rt.to_owned()),
                    expires: Instant::now(),
                });
            }
        }
    }

    *login.profile.lock().await = Some(saved.profile.clone());
    save_persisted_session(
        &app,
        &PersistedAuthSession {
            profile: saved.profile.clone(),
            drive_refresh_token: next_drive_rt,
            firebase_uid: saved.firebase_uid,
            firebase_email: saved.firebase_email,
            firebase_refresh_token: next_fb_rt,
        },
    );
    Ok(Some(saved.profile))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn google_callback_ignores_invalid_state_and_returns_the_expected_code() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let callback = tokio::spawn(callback(listener, "expected"));
        for (state, status) in [("wrong", "400"), ("expected", "200")] {
            let mut socket = TcpStream::connect(address).await.unwrap();
            socket.write_all(format!("GET /oauth/google?state={state}&code=example&picked_file_ids=invited-file HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes()).await.unwrap();
            let mut reply = String::new();
            socket.read_to_string(&mut reply).await.unwrap();
            assert!(reply.starts_with(&format!("HTTP/1.1 {status}")));
        }
        let callback = callback.await.unwrap().unwrap();
        assert_eq!(callback.code, "example");
        assert_eq!(callback.picked_file_ids.as_deref(), Some("invited-file"));
    }

    #[test]
    fn picked_ids_match_accepts_single_or_comma_separated_ids() {
        assert!(picked_ids_match(Some("abc123"), "abc123"));
        assert!(picked_ids_match(Some("other, abc123 ,third"), "abc123"));
        assert!(!picked_ids_match(Some("other"), "abc123"));
        assert!(!picked_ids_match(None, "abc123"));
    }

    #[tokio::test]
    async fn google_callback_surfaces_oauth_error_parameter() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(callback(listener, "s1"));
        let mut socket = TcpStream::connect(address).await.unwrap();
        socket
            .write_all(
                b"GET /oauth/google?state=s1&error=access_denied HTTP/1.1\r\nHost: localhost\r\n\r\n",
            )
            .await
            .unwrap();
        let mut reply = String::new();
        socket.read_to_string(&mut reply).await.unwrap();
        assert!(reply.starts_with("HTTP/1.1 200"));
        let err = handle.await.unwrap().unwrap_err();
        assert!(err.contains("access_denied"), "unexpected err: {err}");
    }

    #[test]
    fn revoked_token_detection_distinguishes_revoked_from_transient_errors() {
        assert!(is_revoked_token_error("HTTP 400: invalid_grant"));
        assert!(is_revoked_token_error("Firebase: TOKEN_EXPIRED"));
        assert!(!is_revoked_token_error("Could not refresh the Google Drive session."));
    }

    #[test]
    fn drive_session_preserves_existing_refresh_token_when_omitted() {
        let token = json!({ "access_token": "a1", "expires_in": 3600 });
        let session = DriveSession::from_token(&token, "a1", Some("rt_old".into()));
        assert_eq!(session.refresh_token.as_deref(), Some("rt_old"));
    }
}
