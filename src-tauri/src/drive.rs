use base64::{Engine, engine::general_purpose::STANDARD};
use crate::online::{
    GoogleLogin, MAX_BYTES, client, decode_snapshot, drive_client, google_client_id,
    loopback_request, random_token, read_body, read_json,
};
use reqwest::{Client, Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::Ipv4Addr,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State};
use tokio::{io::AsyncWriteExt, net::TcpListener, sync::Mutex, time::timeout};

const FILES: &str = "https://www.googleapis.com/drive/v3/files";
const UPLOAD: &str = "https://www.googleapis.com/upload/drive/v3/files";
const EDITABLE_FIELDS: [&str; 5] = ["name", "method", "url", "headers", "parameters"];

#[derive(Default)]
pub struct DriveWrites(Mutex<()>);

#[derive(Default)]
pub struct DriveMediaCache(Mutex<HashMap<String, String>>);

impl DriveMediaCache {
    pub(crate) async fn clear(&self) {
        self.0.lock().await.clear();
    }
}

#[derive(Deserialize)]
struct File {
    id: String,
}

#[derive(Deserialize)]
struct FileList {
    files: Vec<File>,
}

pub(crate) fn file_id(input: &str) -> Result<String, String> {
    let input = input.trim();
    let parsed;
    let id = if let Ok(url) = Url::parse(input) {
        if url.scheme() != "https" {
            return Err("Use an HTTPS PostDove invitation or Google Drive link.".into());
        }
        if url.origin().ascii_serialization() == "https://fiansyahm31125.github.io"
            && url.path() == "/postdove/share.html"
        {
            parsed = url
                .fragment()
                .and_then(|query| {
                    reqwest::Url::parse(&format!("https://localhost/?{query}"))
                        .ok()?
                        .query_pairs()
                        .find(|(key, _)| key == "file")
                        .map(|(_, value)| value.into_owned())
                })
                .unwrap_or_default();
        } else if url.origin().ascii_serialization() == "https://drive.google.com" {
            let segments = url
                .path_segments()
                .into_iter()
                .flatten()
                .collect::<Vec<_>>();
            parsed = if segments.len() >= 3 && segments[0] == "file" && segments[1] == "d" {
                segments[2].to_owned()
            } else if url.path() == "/open" {
                url.query_pairs()
                    .find(|(key, _)| key == "id")
                    .map(|(_, value)| value.into_owned())
                    .unwrap_or_default()
            } else {
                String::new()
            };
        } else {
            return Err("Use a PostDove invitation or a drive.google.com file link.".into());
        }
        &parsed
    } else {
        input
    };
    if !(8..=160).contains(&id.len())
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
    {
        return Err("The link does not contain a valid Google Drive file ID.".into());
    }
    Ok(id.to_owned())
}

async fn find_files(http: &Client, token: &str, query: &str) -> Result<Vec<File>, String> {
    let response = http
        .get(FILES)
        .bearer_auth(token)
        .query(&[
            ("q", query),
            ("fields", "files(id)"),
            ("pageSize", "2"),
            ("orderBy", "createdTime"),
        ])
        .send()
        .await
        .map_err(|_| "Could not connect to Google Drive.")?;
    let list: FileList = read_json(response, 32_000).await?;
    Ok(list.files)
}

async fn find_file(http: &Client, token: &str, query: &str) -> Result<Option<File>, String> {
    Ok(find_files(http, token, query).await?.into_iter().next())
}

async fn root_folder(http: &Client, token: &str) -> Result<String, String> {
    let query = "trashed = false and 'root' in parents and 'me' in owners and mimeType = 'application/vnd.google-apps.folder' and appProperties has { key='postdove' and value='root-v1' }";
    if let Some(folder) = find_file(http, token, query).await? {
        return Ok(folder.id);
    }
    let response = http
        .post(FILES)
        .bearer_auth(token)
        .query(&[("fields", "id")])
        .json(&json!({
            "name": "PostDove",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["root"],
            "appProperties": { "postdove": "root-v1" }
        }))
        .send()
        .await
        .map_err(|_| "Could not create My Drive/PostDove.")?;
    Ok(read_json::<File>(response, 32_000).await?.id)
}

struct SnapshotRemoteMeta {
    last_modifying_email: Option<String>,
    last_modifying_name: Option<String>,
}

fn now_epoch_ms() -> Result<u64, String> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "Could not determine the edit timestamp.")?
        .as_millis() as u64)
}

async fn resolve_actor_email(
    firebase: &crate::firebase::Firebase,
    login: &GoogleLogin,
) -> String {
    if let Ok((_, email)) = firebase.account().await {
        if !email.trim().is_empty() {
            return email;
        }
    }
    if let Some(email) = login.email().await {
        if !email.trim().is_empty() {
            return email;
        }
    }
    "Unknown user".into()
}

fn compute_edit_revision(id: &str, request: &Value, fields: &[&str]) -> String {
    let stamp = request["onlineEditAt"]
        .as_u64()
        .or_else(|| request["lastEdit"]["updatedAt"].as_u64())
        .unwrap_or(0);
    let content = json!([id, request, fields]).to_string();
    format!("{stamp:020}-{:x}", Sha256::digest(content))
}

fn extract_remote_actor(
    request: Option<&Value>,
    snapshot: &Value,
    meta: Option<&SnapshotRemoteMeta>,
    fallback_email: Option<&str>,
) -> (String, String, Option<u64>, Option<String>) {
    let email = request
        .and_then(|req| {
            req["onlineEditBy"]
                .as_str()
                .or_else(|| req["lastEdit"]["email"].as_str())
        })
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            snapshot["snapshotUpdatedBy"]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        })
        .or_else(|| {
            meta.and_then(|m| {
                m.last_modifying_email
                    .as_deref()
                    .or(m.last_modifying_name.as_deref())
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
            })
        })
        .or_else(|| {
            fallback_email
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "Another collaborator".into());

    let synthesized_action = request.and_then(|req| {
        let method = req["method"].as_str().unwrap_or("REQUEST");
        let name = req["name"].as_str().unwrap_or("Shared request");
        let fields: Vec<_> = req["onlineEditFields"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        if fields.is_empty() {
            Some(format!("Updated {method} \"{name}\""))
        } else {
            Some(format!("Edited {method} \"{name}\" ({})", fields.join(", ")))
        }
    });

    let action = request
        .and_then(|req| {
            req["onlineEditAction"]
                .as_str()
                .or_else(|| req["lastEdit"]["action"].as_str())
        })
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            snapshot["snapshotUpdatedAction"]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        })
        .or(synthesized_action)
        .unwrap_or_else(|| "Updated shared collection on Google Drive".into());

    let updated_at = request
        .and_then(|req| {
            req["onlineEditAt"]
                .as_u64()
                .or_else(|| req["lastEdit"]["updatedAt"].as_u64())
        })
        .or_else(|| snapshot["snapshotUpdatedAt"].as_u64());

    let client_id = request
        .and_then(|req| {
            req["onlineEditClientId"]
                .as_str()
                .or_else(|| req["lastEdit"]["clientId"].as_str())
        })
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            snapshot["snapshotUpdatedClientId"]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        });

    (email, action, updated_at, client_id)
}

#[allow(clippy::too_many_arguments)]
fn encode_conflict_error(
    email: &str,
    action: &str,
    updated_at: Option<u64>,
    request_id: Option<&str>,
    request_name: Option<&str>,
    can_overwrite: bool,
    client_id: Option<&str>,
    latest_snapshot: Option<Value>,
) -> String {
    let payload = json!({
        "email": email,
        "action": action,
        "updatedAt": updated_at,
        "requestId": request_id,
        "requestName": request_name,
        "canOverwrite": can_overwrite,
        "clientId": client_id,
        "latestSnapshot": latest_snapshot,
    });
    format!("ONLINE_CONFLICT:{payload}")
}

fn find_pairing_conflict(
    prior: &Value,
    snapshot: &Value,
    meta: Option<&SnapshotRemoteMeta>,
    actor_email: &str,
    client_id: Option<&str>,
    known_edit_at: Option<&HashMap<String, u64>>,
    fallback_email: Option<&str>,
) -> Option<String> {
    let next_by_id: HashMap<&str, &Value> = snapshot["requests"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|req| Some((req["id"].as_str()?, req)))
        .collect();

    for prior_req in prior["requests"].as_array().into_iter().flatten() {
        if prior_req["editedOnline"] != true {
            continue;
        }
        let Some(req_id) = prior_req["id"].as_str() else {
            continue;
        };
        let (remote_email, remote_action, remote_at, remote_client) =
            extract_remote_actor(Some(prior_req), prior, meta, fallback_email);
        let same_client = client_id
            .zip(remote_client.as_deref())
            .is_some_and(|(local, remote)| local == remote);
        if same_client && remote_email.eq_ignore_ascii_case(actor_email) {
            continue;
        }
        let known_at = known_edit_at.and_then(|map| map.get(req_id).copied()).unwrap_or(0);
        let is_unacked = remote_at.unwrap_or(1) > known_at;
        let differs = match next_by_id.get(req_id) {
            Some(next_req) => {
                EDITABLE_FIELDS
                    .into_iter()
                    .any(|field| prior_req[field] != next_req[field])
                    || crate::online::online_config(&prior_req["onlineConfig"])
                        != crate::online::online_config(&next_req["onlineConfig"])
            }
            None => true,
        };
        if differs && (is_unacked || !known_edit_at.is_some_and(|map| map.contains_key(req_id))) {
            return Some(encode_conflict_error(
                &remote_email,
                &remote_action,
                remote_at,
                Some(req_id),
                prior_req["name"].as_str(),
                true,
                remote_client.as_deref(),
                None,
            ));
        }
    }
    None
}

/// Where a shared snapshot was read from, and the version to guard the next write.
enum ShareVersion {
    Drive(Option<reqwest::header::HeaderValue>),
    Relay { owner_uid: String, update_time: String },
}

enum StoreOutcome {
    Saved,
    Conflict,
    Forbidden,
}

/// Read a shared snapshot: the Firestore relay copy first (works for invited
/// collaborators without any Drive file permission), then the Drive file.
async fn load_shared(
    firebase: &crate::firebase::Firebase,
    token: Option<&str>,
    id: &str,
    owner_uid: Option<&str>,
) -> Result<(Value, ShareVersion, Option<SnapshotRemoteMeta>), String> {
    if let Some(owner) = owner_uid {
        if let Ok(Some(doc)) = crate::firebase::relay_get(firebase, owner, id).await {
            let meta = SnapshotRemoteMeta {
                last_modifying_email: doc.updated_by,
                last_modifying_name: None,
            };
            return Ok((
                doc.snapshot,
                ShareVersion::Relay {
                    owner_uid: owner.to_owned(),
                    update_time: doc.update_time,
                },
                Some(meta),
            ));
        }
    }
    let token = token.ok_or(
        "DRIVE_FILE_ACCESS: Google Drive has not allowed PostDove to read this file.",
    )?;
    let (snapshot, etag, meta) = read_snapshot_file_with_meta(token, id).await?;
    Ok((snapshot, ShareVersion::Drive(etag), meta))
}

/// Write a shared snapshot back where it was read from. `owner_recipient` is
/// set when the owner writes: the owner also refreshes its Drive copy and
/// creates the relay copy for shares made before the relay existed.
async fn store_shared(
    firebase: &crate::firebase::Firebase,
    token: Option<&str>,
    id: &str,
    version: &ShareVersion,
    content: &[u8],
    owner_recipient: Option<&str>,
) -> Result<StoreOutcome, String> {
    let text = std::str::from_utf8(content).map_err(|_| "Could not encode the snapshot.")?;
    match version {
        ShareVersion::Relay {
            owner_uid,
            update_time,
        } => {
            match crate::firebase::relay_put(
                firebase,
                owner_uid,
                id,
                owner_recipient,
                text,
                Some(update_time),
            )
            .await?
            {
                crate::firebase::RelayWrite::Saved => {
                    if let (Some(_), Some(token)) = (owner_recipient, token) {
                        let _ = write_drive_snapshot(token, id, content, None).await;
                    }
                    Ok(StoreOutcome::Saved)
                }
                crate::firebase::RelayWrite::Conflict => Ok(StoreOutcome::Conflict),
                crate::firebase::RelayWrite::Denied => Ok(StoreOutcome::Forbidden),
            }
        }
        ShareVersion::Drive(etag) => {
            let token = token.ok_or(
                "DRIVE_FILE_ACCESS: Google Drive has not allowed PostDove to read this file.",
            )?;
            let outcome = write_drive_snapshot(token, id, content, etag.clone()).await?;
            if let (StoreOutcome::Saved, Some(recipient)) = (&outcome, owner_recipient) {
                relay_publish(firebase, id, recipient, text).await;
            }
            Ok(outcome)
        }
    }
}

/// Owner-side, best effort: create or refresh the relay copy. If the sharing
/// rules are not deployed yet this quietly does nothing and Drive keeps working.
async fn relay_publish(firebase: &crate::firebase::Firebase, id: &str, recipient: &str, text: &str) {
    if let Ok(uid) = firebase.uid().await {
        let _ = crate::firebase::relay_put(firebase, &uid, id, Some(recipient), text, None).await;
    }
}

async fn write_drive_snapshot(
    token: &str,
    id: &str,
    content: &[u8],
    etag: Option<reqwest::header::HeaderValue>,
) -> Result<StoreOutcome, String> {
    let upload = client()?
        .patch(format!("{UPLOAD}/{id}"))
        .bearer_auth(token)
        .query(&[("uploadType", "media"), ("fields", "id")])
        .header(reqwest::header::CONTENT_TYPE, "application/json");
    let upload = match etag {
        Some(etag) => upload.header(reqwest::header::IF_MATCH, etag),
        None => upload,
    };
    let response = upload
        .body(content.to_vec())
        .send()
        .await
        .map_err(|_| "Could not update the shared collection.")?;
    match response.status() {
        StatusCode::FORBIDDEN => Ok(StoreOutcome::Forbidden),
        StatusCode::PRECONDITION_FAILED => Ok(StoreOutcome::Conflict),
        _ => {
            let _: File = read_json(response, 32_000).await?;
            Ok(StoreOutcome::Saved)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn publish_pairing(
    firebase: &crate::firebase::Firebase,
    recipient: &str,
    http: &Client,
    token: &str,
    mut snapshot: Value,
    key: &str,
    previous: Option<&str>,
    actor_email: &str,
    action_summary: &str,
    client_id: Option<&str>,
    force: bool,
    known_edit_at: Option<&HashMap<String, u64>>,
    fallback_email: Option<&str>,
) -> Result<String, String> {
    let timestamp = now_epoch_ms()?;
    let own_uid = firebase.uid().await.ok();
    if let Some(id) = previous {
        let (prior, _, meta) =
            load_shared(firebase, Some(token), &file_id(id)?, own_uid.as_deref()).await?;
        if !force {
            if let Some(conflict) = find_pairing_conflict(
                &prior,
                &snapshot,
                meta.as_ref(),
                actor_email,
                client_id,
                known_edit_at,
                fallback_email,
            ) {
                return Err(conflict);
            }
            let edited = prior["requests"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|request| request["editedOnline"] == true)
                .filter_map(|request| Some((request["id"].as_str()?, request)))
                .collect::<HashMap<_, _>>();
            for request in snapshot["requests"].as_array_mut().into_iter().flatten() {
                if let Some(prev) = request["id"].as_str().and_then(|id| edited.get(id)) {
                    for field in EDITABLE_FIELDS {
                        request[field] = prev[field].clone();
                    }
                    request["editedOnline"] = json!(true);
                    request["onlineEditFields"] = prev["onlineEditFields"].clone();
                    request["onlineEditAt"] = prev["onlineEditAt"].clone();
                    if !prev["onlineEditBy"].is_null() {
                        request["onlineEditBy"] = prev["onlineEditBy"].clone();
                    }
                    if !prev["onlineEditAction"].is_null() {
                        request["onlineEditAction"] = prev["onlineEditAction"].clone();
                    }
                    if !prev["onlineEditClientId"].is_null() {
                        request["onlineEditClientId"] = prev["onlineEditClientId"].clone();
                    }
                    let config = crate::online::online_config(&prev["onlineConfig"]);
                    if !config.is_empty() {
                        request["onlineConfig"] = Value::Object(config);
                    }
                }
            }
        } else {
            // Overwrite remote edits cleanly with owner's forced update
            for request in snapshot["requests"].as_array_mut().into_iter().flatten() {
                request["editedOnline"] = json!(true);
                request["onlineEditFields"] = json!(EDITABLE_FIELDS);
                request["onlineEditBy"] = json!(actor_email);
                request["onlineEditAction"] = json!(action_summary);
                request["onlineEditAt"] = json!(timestamp);
                if let Some(cid) = client_id {
                    request["onlineEditClientId"] = json!(cid);
                }
            }
        }
    }
    snapshot["format"] = json!("postdove-drive-v1");
    snapshot["snapshotUpdatedBy"] = json!(actor_email);
    snapshot["snapshotUpdatedAction"] = json!(action_summary);
    snapshot["snapshotUpdatedAt"] = json!(timestamp);
    if let Some(cid) = client_id {
        snapshot["snapshotUpdatedClientId"] = json!(cid);
    }
    let content = serde_json::to_vec(&snapshot).map_err(|_| "Could not encode the snapshot.")?;
    if content.len() > MAX_BYTES {
        return Err("This folder snapshot exceeds the size limit.".into());
    }
    let mut metadata = json!({
        "name": "Shared collections.json",
        "mimeType": "application/json",
        "writersCanShare": false,
        "appProperties": {"postdovePairing":key}
    });
    let (method, endpoint) = match previous {
        Some(id) => (Method::PATCH, format!("{UPLOAD}/{}", file_id(id)?)),
        None => {
            metadata["parents"] = json!([root_folder(http, token).await?]);
            (Method::POST, UPLOAD.to_owned())
        }
    };
    let id = upload_json(
        http,
        token,
        method,
        &endpoint,
        &metadata,
        &content,
        None,
    )
    .await?;
    if let Ok(text) = std::str::from_utf8(&content) {
        relay_publish(firebase, &id, recipient, text).await;
    }
    Ok(id)
}

async fn upload_json(
    http: &Client,
    token: &str,
    method: Method,
    endpoint: &str,
    metadata: &Value,
    content: &[u8],
    etag: Option<reqwest::header::HeaderValue>,
) -> Result<String, String> {
    let mut entropy = [0u8; 16];
    getrandom::fill(&mut entropy).map_err(|_| "Could not prepare the upload.")?;
    let boundary = format!("postdove_{:x}", u128::from_be_bytes(entropy));
    let mut body = format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{metadata}\r\n--{boundary}\r\nContent-Type: application/json\r\n\r\n").into_bytes();
    body.extend_from_slice(content);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    let mut attempt = 0;
    loop {
        let upload = http
            .request(method.clone(), endpoint)
            .bearer_auth(token)
            .query(&[("uploadType", "multipart"), ("fields", "id")])
            .header(
                "Content-Type",
                format!("multipart/related; boundary={boundary}"),
            );
        let upload = if let Some(etag) = etag.as_ref() {
            upload.header(reqwest::header::IF_MATCH, etag.clone())
        } else {
            upload
        };
        let send_res = upload.body(body.clone()).send().await;
        match send_res {
            Ok(response) => {
                if response.status() == StatusCode::PRECONDITION_FAILED {
                    return Err("This Drive file changed in another window or computer. Reopen the workspace before saving.".into());
                }
                match read_json::<File>(response, 32_000).await {
                    Ok(file) => return file_id(&file.id),
                    Err(err) if attempt == 0 && (err.contains("HTTPS") || err.contains("timed out")) => {
                        attempt += 1;
                        tokio::time::sleep(Duration::from_millis(350)).await;
                        continue;
                    }
                    Err(err) => return Err(err),
                }
            }
            Err(_) if attempt == 0 => {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(350)).await;
                continue;
            }
            Err(_) => return Err("Could not save the file to Google Drive.".into()),
        }
    }
}

const WORKSPACE_LIMIT: usize = 24 * 1024 * 1024;

struct PrivateDriveFile {
    id: String,
    etag: Option<reqwest::header::HeaderValue>,
    digest: String,
    data: Value,
}

async fn private_folder(http: &Client, token: &str) -> Result<String, String> {
    let folder = file_id(&root_folder(http, token).await?)?;
    let response = http
        .get(format!("{FILES}/{folder}"))
        .bearer_auth(token)
        .query(&[("fields", "ownedByMe,shared")])
        .send()
        .await
        .map_err(|_| "Could not verify the PostDove folder permissions.")?;
    let metadata: Value = read_json(response, 32_000).await?;
    if metadata["ownedByMe"] != true || metadata["shared"] != false {
        return Err(
            "The PostDove folder must be private before workspace files can be stored there."
                .into(),
        );
    }
    Ok(folder)
}

async fn private_file(
    http: &Client,
    token: &str,
    tag: &str,
) -> Result<Option<PrivateDriveFile>, String> {
    let folder = private_folder(http, token).await?;
    let query = format!(
        "trashed = false and ('{folder}' in parents or 'root' in parents) and 'me' in owners and appProperties has {{ key='postdovePrivate' and value='{tag}' }}"
    );
    let mut files = find_files(http, token, &query).await?.into_iter();
    let Some(file) = files.next() else {
        return Ok(None);
    };
    if files.next().is_some() {
        return Err("More than one private PostDove file matches this workspace or pairing data. Resolve the duplicates before opening it.".into());
    }
    let id = file_id(&file.id)?;
    let metadata = http
        .get(format!("{FILES}/{id}"))
        .bearer_auth(token)
        .query(&[("fields", "ownedByMe,shared,parents")])
        .send()
        .await
        .map_err(|_| "Could not check private Drive file access.")?;
    let metadata: Value = read_json(metadata, 32_000).await?;
    if metadata["ownedByMe"] != true || metadata["shared"] != false {
        return Err("A private PostDove file is shared. Remove its sharing permissions in Google Drive to continue.".into());
    }
    if metadata["parents"][0].as_str() != Some(folder.as_str()) {
        let previous = metadata["parents"][0]
            .as_str()
            .ok_or("Drive did not report the private file's current folder.")?;
        let response = http
            .patch(format!("{FILES}/{id}"))
            .bearer_auth(token)
            .query(&[
                ("addParents", folder.as_str()),
                ("removeParents", previous),
                ("fields", "id,parents,shared"),
            ])
            .json(&json!({}))
            .send()
            .await
            .map_err(|_| "Could not move the private file into PostDove.")?;
        let moved: Value = read_json(response, 32_000).await?;
        if moved["id"].as_str() != Some(id.as_str())
            || moved["parents"][0].as_str() != Some(folder.as_str())
            || moved["shared"] != false
        {
            return Err("Could not verify that the private file was moved into PostDove.")?;
        }
    }
    let mut media_attempt = 0;
    let (etag, bytes) = loop {
        let response = http
            .get(format!("{FILES}/{id}"))
            .bearer_auth(token)
            .query(&[("alt", "media")])
            .send()
            .await
            .map_err(|_| "Could not read the workspace from Google Drive.")?;
        let etag = response.headers().get(reqwest::header::ETAG).cloned();
        match read_body(response, WORKSPACE_LIMIT).await {
            Ok(bytes) => break (etag, bytes),
            Err(err) if media_attempt == 0 && (err.contains("HTTPS") || err.contains("timed out")) => {
                media_attempt += 1;
                tokio::time::sleep(Duration::from_millis(350)).await;
                continue;
            }
            Err(err) => return Err(err),
        }
    };
    let digest = format!("{:x}", Sha256::digest(&bytes));
    let data = serde_json::from_slice(&bytes)
        .map_err(|_| "The PostDove file in Drive contains invalid JSON.")?;
    Ok(Some(PrivateDriveFile {
        id,
        etag,
        digest,
        data,
    }))
}

async fn save_private_file(
    http: &Client,
    token: &str,
    tag: &str,
    name: &str,
    file: Option<PrivateDriveFile>,
    data: &Value,
) -> Result<(String, String), String> {
    let content = serde_json::to_vec(data).map_err(|_| "Could not encode the Drive file.")?;
    if content.len() > WORKSPACE_LIMIT {
        return Err("The workspace exceeds the 24 MiB Google Drive limit in PostDove.".into());
    }
    let digest = format!("{:x}", Sha256::digest(&content));
    let mut metadata =
        json!({"name":name, "mimeType":"application/json","appProperties":{"postdovePrivate":tag}});
    let (method, endpoint, etag) = match file {
        Some(file) => (Method::PATCH, format!("{UPLOAD}/{}", file.id), file.etag),
        None => {
            metadata["parents"] = json!([private_folder(http, token).await?]);
            (Method::POST, UPLOAD.to_owned(), None)
        }
    };
    let id = upload_json(http, token, method, &endpoint, &metadata, &content, etag).await?;
    Ok((id, digest))
}

#[derive(Default)]
pub struct CloudWorkspace(Mutex<Option<WorkspaceSession>>);

struct WorkspaceSession {
    account: String,
    nonce: String,
    baseline: Option<(String, String)>,
}

#[tauri::command]
pub async fn drive_load_workspace(
    cloud: State<'_, CloudWorkspace>,
    login: State<'_, GoogleLogin>,
    firebase: State<'_, crate::firebase::Firebase>,
    lan: State<'_, std::sync::Arc<crate::lan::Lan>>,
) -> Result<Value, String> {
    let mut current = cloud.0.lock().await;
    let (account, _) = firebase.account().await?;
    let token = login.drive_token().await?;
    let file = private_file(&drive_client()?, &token, "workspace-v1").await?;
    let nonce = random_token()?;
    let (workspace, baseline) = if let Some(file) = file {
        let workspace = &file.data["workspace"];
        if file.data["format"] != "postdove-workspace-v1"
            || !workspace["folders"].is_array()
            || !workspace["requests"].is_array()
            || !workspace["environments"].is_array()
            || !workspace["history"].is_array()
        {
            return Err(
                "The saved PostDove workspace in Google Drive has an unsupported format.".into(),
            );
        }
        lan.set_workspace(workspace)?;
        (Some(workspace.clone()), Some((file.id, file.digest)))
    } else {
        lan.set_workspace(&json!({}))?;
        (None, None)
    };
    *current = Some(WorkspaceSession {
        account,
        nonce: nonce.clone(),
        baseline,
    });
    Ok(json!({"workspace": workspace, "session": nonce}))
}

#[tauri::command]
pub async fn drive_save_workspace(
    cloud: State<'_, CloudWorkspace>,
    media_cache: State<'_, DriveMediaCache>,
    login: State<'_, GoogleLogin>,
    firebase: State<'_, crate::firebase::Firebase>,
    lan: State<'_, std::sync::Arc<crate::lan::Lan>>,
    mut workspace: Value,
    session: String,
) -> Result<(), String> {
    let mut current = cloud.0.lock().await;
    let (uid, _) = firebase.account().await?;
    let active = current
        .as_mut()
        .filter(|active| active.account == uid && active.nonce == session)
        .ok_or("This window is not connected to the current account's Drive workspace.")?;
    let token = login.drive_token().await?;
    let http = drive_client()?;
    offload_workspace_media(&http, &token, &media_cache, &mut workspace).await?;
    let data = json!({"format":"postdove-workspace-v1","workspace":workspace});

    // Fast path: when we already have a baseline (id, sha256), check remote metadata
    // instead of downloading the entire multi-MB workspace JSON on every folder/request save.
    let mut fast_saved = false;
    if let Some((baseline_id, baseline_digest)) = active.baseline.as_ref() {
        if let Ok(meta_res) = http
            .get(format!("{FILES}/{baseline_id}"))
            .bearer_auth(&token)
            .query(&[("fields", "id,ownedByMe,shared,trashed,sha256Checksum")])
            .send()
            .await
        {
            if let Ok(meta) = read_json::<Value>(meta_res, 32_000).await {
                if meta["trashed"] == false
                    && meta["ownedByMe"] == true
                    && meta["shared"] == false
                {
                    if let Some(remote_sha) = meta["sha256Checksum"].as_str() {
                        if remote_sha != baseline_digest {
                            return Err(
                                "The Drive workspace changed in another window or computer. Reopen it before saving."
                                    .into(),
                            );
                        }
                        let content = serde_json::to_vec(&data)
                            .map_err(|_| "Could not encode the Drive file.")?;
                        if content.len() > WORKSPACE_LIMIT {
                            return Err("The workspace exceeds the 24 MiB Google Drive limit in PostDove.".into());
                        }
                        let new_digest = format!("{:x}", Sha256::digest(&content));
                        if &new_digest != baseline_digest {
                            let metadata = json!({
                                "name": "PostDove Workspace.json",
                                "mimeType": "application/json",
                                "appProperties": { "postdovePrivate": "workspace-v1" }
                            });
                            let id = upload_json(
                                &http,
                                &token,
                                Method::PATCH,
                                &format!("{UPLOAD}/{baseline_id}"),
                                &metadata,
                                &content,
                                None,
                            )
                            .await?;
                            active.baseline = Some((id, new_digest));
                        }
                        fast_saved = true;
                    }
                }
            }
        }
    }

    if !fast_saved {
        let file = private_file(&http, &token, "workspace-v1").await?;
        let unchanged = match (&active.baseline, &file) {
            (None, None) => true,
            (Some((id, digest)), Some(file)) => id == &file.id && digest == &file.digest,
            _ => false,
        };
        if !unchanged {
            return Err(
                "The Drive workspace changed in another window or computer. Reopen it before saving."
                    .into(),
            );
        }
        if !file.as_ref().is_some_and(|file| file.data == data) {
            let baseline = save_private_file(
                &http,
                &token,
                "workspace-v1",
                "PostDove Workspace.json",
                file,
                &data,
            )
            .await?;
            active.baseline = Some(baseline);
        }
    }
    if firebase
        .account()
        .await
        .is_ok_and(|(account, _)| account == uid)
    {
        lan.set_workspace(&data["workspace"])?;
    }
    Ok(())
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlinePairing {
    email: String,
    folder_ids: Vec<String>,
    file_id: String,
}

async fn pairing_directory(
    app: &AppHandle,
    firebase: &crate::firebase::Firebase,
) -> Result<(PathBuf, String), String> {
    let (uid, email) = firebase.account().await?;
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("online-pairings")
        .join(format!("{:x}", Sha256::digest(uid)));
    Ok((directory, email))
}

fn read_pairing(path: &Path) -> Result<Option<OnlinePairing>, String> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub async fn drive_pairings(
    app: AppHandle,
    login: State<'_, GoogleLogin>,
    writes: State<'_, DriveWrites>,
    firebase: State<'_, crate::firebase::Firebase>,
) -> Result<Vec<OnlinePairing>, String> {
    let _guard = writes.0.lock().await;
    let (directory, _) = pairing_directory(&app, &firebase).await?;
    let token = login.drive_token().await?;
    let (_, pairings) = load_drive_pairings(&client()?, &token, &directory).await?;
    Ok(pairings)
}

fn load_pairings(directory: &Path) -> Result<Vec<OnlinePairing>, String> {
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(error) => return Err(error.to_string()),
    };
    let mut pairings = Vec::new();
    for entry in entries {
        let path = entry.map_err(|error| error.to_string())?.path();
        if path
            .extension()
            .is_some_and(|extension| extension == "json")
        {
            if let Some(pairing) = read_pairing(&path)? {
                pairings.push(pairing);
            }
        }
    }
    pairings.sort_by(|a, b| a.email.cmp(&b.email));
    Ok(pairings)
}

const PAIRINGS_TAG: &str = "pairings-v1";
const PAIRINGS_NAME: &str = "PostDove Online Pairings.json";

async fn load_drive_pairings(
    http: &Client,
    token: &str,
    legacy: &Path,
) -> Result<(Option<PrivateDriveFile>, Vec<OnlinePairing>), String> {
    let file = private_file(http, token, PAIRINGS_TAG).await?;
    if let Some(file) = file {
        let pairings = serde_json::from_value(file.data.clone()).map_err(
            |_| "The saved PostDove pairings file in Google Drive has an unsupported format.",
        )?;
        return Ok((Some(file), pairings));
    }
    let pairings = load_pairings(legacy)?;
    if pairings.is_empty() {
        return Ok((None, pairings));
    }
    save_drive_pairings(http, token, None, &pairings).await?;
    let file = private_file(http, token, PAIRINGS_TAG)
        .await?
        .ok_or("Could not verify the migrated pairings in Google Drive.")?;
    Ok((Some(file), pairings))
}

async fn save_drive_pairings(
    http: &Client,
    token: &str,
    file: Option<PrivateDriveFile>,
    pairings: &[OnlinePairing],
) -> Result<(), String> {
    let data =
        serde_json::to_value(pairings).map_err(|_| "Could not encode the online pairings.")?;
    save_private_file(http, token, PAIRINGS_TAG, PAIRINGS_NAME, file, &data).await?;
    Ok(())
}

#[tauri::command]
pub async fn drive_outgoing_edits(
    app: AppHandle,
    login: State<'_, GoogleLogin>,
    firebase: State<'_, crate::firebase::Firebase>,
) -> Result<Vec<Value>, String> {
    let (directory, _) = pairing_directory(&app, &firebase).await?;
    let token = login.drive_token().await?;
    let own_uid = firebase.uid().await.ok();
    let (_, pairings) = load_drive_pairings(&client()?, &token, &directory).await?;
    let mut edits = Vec::new();
    for pairing in pairings {
        let Ok(id) = file_id(&pairing.file_id) else {
            continue;
        };
        let Ok((snapshot, version, meta)) =
            load_shared(&firebase, Some(&token), &id, own_uid.as_deref()).await
        else {
            continue;
        };
        if matches!(version, ShareVersion::Drive(_)) {
            // Share made before the relay existed: give the recipient a relay copy.
            if let Ok(text) = serde_json::to_string(&snapshot) {
                relay_publish(&firebase, &id, &pairing.email, &text).await;
            }
        }
        let encoded = serde_json::to_vec(&snapshot).map_err(|error| error.to_string())?;
        let Ok(public) = decode_snapshot(&encoded) else {
            continue;
        };
        for raw in snapshot["requests"].as_array().into_iter().flatten() {
            if raw["editedOnline"] != true {
                continue;
            }
            let Some(request) = public["requests"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|request| request["id"] == raw["id"])
            else {
                continue;
            };
            if !request["folderId"]
                .as_str()
                .is_some_and(|folder| pairing.folder_ids.iter().any(|id| id == folder))
            {
                continue;
            }
            let fields: Vec<_> = EDITABLE_FIELDS
                .into_iter()
                .filter(|&field| {
                    raw["onlineEditFields"]
                        .as_array()
                        .is_none_or(|fields| fields.iter().any(|value| value == field))
                })
                .collect();
            let (edit_email, edit_action, edit_at, edit_client_id) =
                extract_remote_actor(Some(raw), &snapshot, meta.as_ref(), Some(&pairing.email));
            let revision = compute_edit_revision(&id, request, &fields);
            edits.push(json!({
                "request": request,
                "fields": fields,
                "revision": revision,
                "email": edit_email,
                "action": edit_action,
                "updatedAt": edit_at,
                "clientId": edit_client_id,
                "fileId": id,
                "pairingEmail": pairing.email,
            }));
        }
    }
    Ok(edits)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn drive_share_enabled(
    app: AppHandle,
    login: State<'_, GoogleLogin>,
    writes: State<'_, DriveWrites>,
    firebase: State<'_, crate::firebase::Firebase>,
    email: String,
    workspace: Value,
    force: Option<bool>,
    client_id: Option<String>,
    action_summary: Option<String>,
    known_edit_at: Option<HashMap<String, u64>>,
) -> Result<Option<String>, String> {
    let _guard = writes.0.lock().await;
    let email = email.trim().to_lowercase();
    let (directory, sender) = pairing_directory(&app, &firebase).await?;
    if email == sender
        || email.len() > 254
        || !email.split_once('@').is_some_and(|(name, domain)| {
            !name.is_empty()
                && domain.contains('.')
                && !domain.contains('@')
                && !email.chars().any(char::is_whitespace)
        })
    {
        return Err("Enter another Google account’s email address.".into());
    }
    let token = login.drive_token().await?;
    let http = client()?;
    let (file, mut pairings) = load_drive_pairings(&http, &token, &directory).await?;
    let previous = pairings
        .iter()
        .find(|pairing| pairing.email == email)
        .cloned();
    let mut snapshot = crate::lan::public_snapshot(&workspace, |folder| folder["lanShared"] == true);
    // Copy explicit onlineConfig from local workspace requests if provided
    if let (Some(src_reqs), Some(dst_reqs)) = (
        workspace["requests"].as_array(),
        snapshot["requests"].as_array_mut(),
    ) {
        for dst in dst_reqs.iter_mut() {
            if let Some(src) = src_reqs.iter().find(|s| s["id"] == dst["id"]) {
                let config = crate::online::online_config(src);
                if !config.is_empty() {
                    dst["onlineConfig"] = Value::Object(config);
                }
            }
        }
    }
    let enabled: Vec<String> = snapshot["folders"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|folder| folder["id"].as_str().map(str::to_owned))
        .collect();
    if enabled.is_empty() {
        return Err("Turn on at least one collection before sharing.".into());
    }
    if previous
        .as_ref()
        .is_some_and(|pairing| pairing.folder_ids.iter().any(|id| !enabled.contains(id)))
    {
        return Err("Restore the previously shared collections before updating this pairing, or disconnect it.".into());
    }
    let folder_names: Vec<_> = snapshot["folders"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|folder| folder["name"].as_str())
        .take(3)
        .collect();
    let resolved_action = action_summary
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| {
            if folder_names.is_empty() {
                "Updated shared collections".into()
            } else {
                format!("Updated shared collections ({})", folder_names.join(", "))
            }
        });
    let key = format!("{:x}", Sha256::digest(email.as_bytes()));
    let id = publish_pairing(
        &firebase,
        &email,
        &http,
        &token,
        snapshot,
        &key,
        previous.as_ref().map(|pairing| pairing.file_id.as_str()),
        &sender,
        &resolved_action,
        client_id.as_deref(),
        force.unwrap_or(false),
        known_edit_at.as_ref(),
        Some(&email),
    )
    .await?;
    let permissions = recipient_permissions(&http, &token, &id, &email).await?;
    if permissions.is_empty() {
        let response = http
            .post(format!("{FILES}/{id}/permissions"))
            .bearer_auth(&token)
            .query(&[("fields", "id"), ("sendNotificationEmail", "false")])
            .json(&json!({"type":"user","role":"writer","emailAddress":email}))
            .send()
            .await
            .map_err(|_| "Could not grant Editor access.")?;
        let response = if response.status() == StatusCode::BAD_REQUEST {
            // Google Drive returns HTTP 400 with sendNotificationEmail=false for accounts
            // that require an invite notification email; retry with notification enabled.
            http.post(format!("{FILES}/{id}/permissions"))
                .bearer_auth(&token)
                .query(&[("fields", "id"), ("sendNotificationEmail", "true")])
                .json(&json!({"type":"user","role":"writer","emailAddress":email}))
                .send()
                .await
                .map_err(|_| "Could not grant Editor access.")?
        } else {
            response
        };
        let _: Value = read_json(response, 32_000).await?;
    } else {
        for (permission, role) in permissions {
            if role == "writer" {
                continue;
            }
            let mut url =
                Url::parse(&format!("{FILES}/{id}/permissions")).map_err(|e| e.to_string())?;
            url.path_segments_mut()
                .map_err(|_| "Invalid Drive permissions URL.")?
                .push(&permission);
            let response = http
                .patch(url)
                .bearer_auth(&token)
                .json(&json!({"role":"writer"}))
                .send()
                .await
                .map_err(|_| "Could not upgrade the pairing to Editor access.")?;
            let _: Value = read_json(response, 32_000).await?;
        }
    }
    pairings.retain(|pairing| pairing.email != email);
    pairings.push(OnlinePairing {
        email: email.clone(),
        folder_ids: enabled,
        file_id: id.clone(),
    });
    pairings.sort_by(|a, b| a.email.cmp(&b.email));
    save_drive_pairings(&http, &token, file, &pairings).await?;
    Ok(crate::firebase::notify(&firebase, &email, &id).await.err())
}

async fn recipient_permissions(
    http: &Client,
    token: &str,
    id: &str,
    email: &str,
) -> Result<Vec<(String, String)>, String> {
    let mut page = None;
    let mut matches = Vec::new();
    loop {
        let request = http
            .get(format!("{FILES}/{id}/permissions"))
            .bearer_auth(token)
            .query(&[(
                "fields",
                "nextPageToken,permissions(id,type,role,emailAddress)",
            )]);
        let request = match &page {
            Some(page) => request.query(&[("pageToken", page)]),
            None => request,
        };
        let response = request
            .send()
            .await
            .map_err(|_| "Could not check sharing permissions.")?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err("The shared snapshot could not be found in your Google Drive.".into());
        }
        let data: Value = read_json(response, 100_000).await?;
        for permission in data["permissions"].as_array().into_iter().flatten() {
            if permission["type"] == "user"
                && matches!(permission["role"].as_str(), Some("reader" | "writer"))
                && permission["emailAddress"]
                    .as_str()
                    .is_some_and(|address| address.eq_ignore_ascii_case(email))
            {
                if let Some(id) = permission["id"].as_str() {
                    matches.push((
                        id.to_owned(),
                        permission["role"].as_str().unwrap_or_default().to_owned(),
                    ));
                }
            }
        }
        page = data["nextPageToken"].as_str().map(str::to_owned);
        if page.is_none() {
            return Ok(matches);
        }
    }
}

#[tauri::command]
pub async fn drive_disconnect_pairing(
    app: AppHandle,
    login: State<'_, GoogleLogin>,
    writes: State<'_, DriveWrites>,
    firebase: State<'_, crate::firebase::Firebase>,
    email: String,
) -> Result<(), String> {
    let _guard = writes.0.lock().await;
    let (directory, _) = pairing_directory(&app, &firebase).await?;
    let token = login.drive_token().await?;
    let http = client()?;
    let (file, mut pairings) = load_drive_pairings(&http, &token, &directory).await?;
    let pairing = pairings
        .iter()
        .find(|pairing| pairing.email == email)
        .ok_or("This online pairing is no longer active.")?;
    let id = file_id(&pairing.file_id)?;
    let endpoint =
        Url::parse(&format!("{FILES}/{id}/permissions")).map_err(|error| error.to_string())?;
    let response = http
        .get(format!("{FILES}/{id}"))
        .bearer_auth(&token)
        .query(&[("fields", "id")])
        .send()
        .await
        .map_err(|_| "Could not check the shared snapshot.")?;
    if response.status() != StatusCode::NOT_FOUND {
        let _: File = read_json(response, 32_000).await?;
        for (permission, _) in recipient_permissions(&http, &token, &id, &pairing.email).await? {
            let mut url = endpoint.clone();
            url.path_segments_mut()
                .map_err(|_| "Invalid Drive permissions URL.")?
                .push(&permission);
            let response = http
                .delete(url)
                .bearer_auth(&token)
                .send()
                .await
                .map_err(|_| "Could not remove sharing access.")?;
            if response.status() != StatusCode::NOT_FOUND && !response.status().is_success() {
                return Err(format!(
                    "Could not remove sharing access (HTTP {}).",
                    response.status()
                ));
            }
        }
    }
    crate::firebase::withdraw(&firebase, &pairing.email, &id).await?;
    crate::firebase::relay_delete(&firebase, &id).await?;
    pairings.retain(|pairing| pairing.email != email);
    save_drive_pairings(&http, &token, file, &pairings).await
}

#[tauri::command]
pub async fn drive_read(
    login: State<'_, GoogleLogin>,
    firebase: State<'_, crate::firebase::Firebase>,
    link: String,
) -> Result<Value, String> {
    let id = file_id(&link)?;
    let token = login.drive_token().await.ok();
    let owner = crate::firebase::relay_owner(&firebase, &id).await;
    let (snapshot, _, _) = load_shared(&firebase, token.as_deref(), &id, owner.as_deref()).await?;
    decode_snapshot(&serde_json::to_vec(&snapshot).map_err(|_| "Could not encode the snapshot.")?)
}

async fn read_snapshot(token: &str, id: &str) -> Result<Value, String> {
    let (snapshot, _) = read_snapshot_file(token, id).await?;
    decode_snapshot(&serde_json::to_vec(&snapshot).map_err(|_| "Could not encode the snapshot.")?)
}

async fn read_snapshot_meta(token: &str, id: &str) -> Option<SnapshotRemoteMeta> {
    let response = client()
        .ok()?
        .get(format!("{FILES}/{id}"))
        .bearer_auth(token)
        .query(&[("fields", "lastModifyingUser(emailAddress,displayName)")])
        .send()
        .await
        .ok()?;
    let data: Value = read_json(response, 32_000).await.ok()?;
    let user = &data["lastModifyingUser"];
    Some(SnapshotRemoteMeta {
        last_modifying_email: user["emailAddress"].as_str().map(str::to_owned),
        last_modifying_name: user["displayName"].as_str().map(str::to_owned),
    })
}

async fn read_snapshot_file_with_meta(
    token: &str,
    id: &str,
) -> Result<
    (
        Value,
        Option<reqwest::header::HeaderValue>,
        Option<SnapshotRemoteMeta>,
    ),
    String,
> {
    let (snapshot, etag) = read_snapshot_file(token, id).await?;
    let meta = read_snapshot_meta(token, id).await;
    Ok((snapshot, etag, meta))
}

async fn read_snapshot_file(
    token: &str,
    id: &str,
) -> Result<(Value, Option<reqwest::header::HeaderValue>), String> {
    let http = drive_client()?;
    let mut attempt = 0;
    loop {
        let response = http
            .get(format!("{FILES}/{id}"))
            .bearer_auth(token)
            .query(&[("alt", "media")])
            .send()
            .await;
        match response {
            Ok(resp) => {
                if matches!(
                    resp.status(),
                    StatusCode::NOT_FOUND | StatusCode::FORBIDDEN
                ) {
                    return Err(
                        "DRIVE_FILE_ACCESS: Google Drive has not allowed PostDove to read this file.".into(),
                    );
                }
                let etag = resp.headers().get(reqwest::header::ETAG).cloned();
                match read_body(resp, MAX_BYTES).await {
                    Ok(bytes) => {
                        let snapshot = serde_json::from_slice(&bytes)
                            .map_err(|_| "The file is not a PostDove snapshot.")?;
                        return Ok((snapshot, etag));
                    }
                    Err(err) if attempt == 0 && (err.contains("HTTPS") || err.contains("timed out")) => {
                        attempt += 1;
                        tokio::time::sleep(Duration::from_millis(350)).await;
                        continue;
                    }
                    Err(err) => return Err(err),
                }
            }
            Err(_) if attempt == 0 => {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(350)).await;
                continue;
            }
            Err(_) => return Err("Could not read the Drive snapshot.".into()),
        }
    }
}

fn detect_request_conflict(
    request: &Value,
    expected: &Value,
    snapshot: &Value,
    meta: Option<&SnapshotRemoteMeta>,
    actor_email: &str,
    client_id: Option<&str>,
) -> Option<(String, String, Option<u64>, Option<String>)> {
    let field_diff = EDITABLE_FIELDS
        .into_iter()
        .any(|field| request[field] != expected[field]);
    let previous_config = crate::online::online_config(&request["onlineConfig"]);
    let config_diff = previous_config != crate::online::online_config(&expected["onlineConfig"]);
    let (remote_email, remote_action, remote_at, remote_client) =
        extract_remote_actor(Some(request), snapshot, meta, None);
    let expected_at = expected["lastEdit"]["updatedAt"]
        .as_u64()
        .or_else(|| expected["onlineEditAt"].as_u64())
        .unwrap_or(0);
    let same_client = client_id
        .zip(remote_client.as_deref())
        .is_some_and(|(local, remote)| local == remote);
    let newer_remote_by_other = remote_at.is_some_and(|at| at > expected_at)
        && (!same_client || !remote_email.eq_ignore_ascii_case(actor_email));
    if field_diff || config_diff || newer_remote_by_other {
        Some((remote_email, remote_action, remote_at, remote_client))
    } else {
        None
    }
}

fn apply_online_request_mutation(
    request: &mut Value,
    snapshot: &mut Value,
    request_id: &str,
    draft: &Value,
    actor_email: &str,
    action_summary: Option<&str>,
    client_id: Option<&str>,
    force: bool,
) -> Result<(), String> {
    let previous_config = crate::online::online_config(&request["onlineConfig"]);
    let mut config = previous_config.clone();
    config.extend(crate::online::online_config(&draft["onlineConfig"]));
    let safe_input = json!({
        "folders": [{"id":"online", "name":"Online"}],
        "requests": [{
            "id": request_id, "folderId":"online",
            "name":draft["name"], "method":draft["method"], "url":draft["url"],
            "headers":draft["headers"], "params":draft["params"],
        }]
    });
    let safe = crate::lan::public_snapshot(&safe_input, |_| true);
    let edit = safe["requests"].get(0).ok_or("Invalid online request.")?;
    let changed: Vec<_> = EDITABLE_FIELDS
        .into_iter()
        .filter(|&field| request[field] != edit[field])
        .collect();
    if changed.is_empty() && config == previous_config && !force {
        return Err("There are no changes to save.".into());
    }
    if !config.is_empty() {
        request["onlineConfig"] = Value::Object(config);
    }
    let mut fields: Vec<_> = EDITABLE_FIELDS
        .into_iter()
        .filter(|&field| {
            request["onlineEditFields"]
                .as_array()
                .is_some_and(|fields| fields.iter().any(|value| value == field))
        })
        .collect();
    if force || (request["editedOnline"] == true && request["onlineEditFields"].is_null()) {
        fields = EDITABLE_FIELDS.to_vec();
    }
    for field in &changed {
        request[*field] = edit[*field].clone();
        if !fields.contains(field) {
            fields.push(*field);
        }
    }
    let resolved_action = action_summary
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            let method = edit["method"].as_str().unwrap_or("REQUEST");
            let name = edit["name"].as_str().unwrap_or("Request");
            if changed.is_empty() {
                format!("Updated {method} \"{name}\"")
            } else {
                format!("Edited {method} \"{name}\" ({})", changed.join(", "))
            }
        });
    let timestamp = now_epoch_ms()?;
    let next_stamp = timestamp.max(
        request["onlineEditAt"]
            .as_u64()
            .unwrap_or(0)
            .saturating_add(1),
    );
    request["editedOnline"] = json!(true);
    request["onlineEditFields"] = json!(fields);
    request["onlineEditAt"] = json!(next_stamp);
    request["onlineEditBy"] = json!(actor_email);
    request["onlineEditAction"] = json!(resolved_action);
    if let Some(cid) = client_id {
        request["onlineEditClientId"] = json!(cid);
    }
    snapshot["snapshotUpdatedBy"] = json!(actor_email);
    snapshot["snapshotUpdatedAction"] = json!(resolved_action);
    snapshot["snapshotUpdatedAt"] = json!(next_stamp);
    if let Some(cid) = client_id {
        snapshot["snapshotUpdatedClientId"] = json!(cid);
    }
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn drive_save_request(
    login: State<'_, GoogleLogin>,
    writes: State<'_, DriveWrites>,
    firebase: State<'_, crate::firebase::Firebase>,
    link: String,
    request_id: String,
    expected: Value,
    draft: Value,
    client_id: Option<String>,
    action_summary: Option<String>,
    force: Option<bool>,
) -> Result<Value, String> {
    let _guard = writes.0.lock().await;
    let id = file_id(&link)?;
    let token = login.drive_token().await.ok();
    let owner = crate::firebase::relay_owner(&firebase, &id).await;
    let actor_email = resolve_actor_email(&firebase, &login).await;
    let force = force.unwrap_or(false);

    for attempt in 0..2 {
        let (mut snapshot, version, meta) =
            load_shared(&firebase, token.as_deref(), &id, owner.as_deref()).await?;
        if snapshot["format"] != "postdove-drive-v1" {
            return Err("The file is not a PostDove snapshot.".into());
        }
        let encoded_before = serde_json::to_vec(&snapshot).ok();
        let (snap_email, snap_action, snap_at, snap_client) =
            extract_remote_actor(None, &snapshot, meta.as_ref(), None);
        let request_pos = snapshot["requests"]
            .as_array()
            .into_iter()
            .flatten()
            .position(|request| request["id"].as_str() == Some(request_id.as_str()));
        let Some(pos) = request_pos else {
            let latest = encoded_before.as_deref().and_then(|b| decode_snapshot(b).ok());
            return Err(encode_conflict_error(
                &snap_email,
                &snap_action,
                snap_at,
                Some(&request_id),
                draft["name"].as_str(),
                false,
                snap_client.as_deref(),
                latest,
            ));
        };
        if !force {
            let req_ref = &snapshot["requests"][pos];
            if let Some((email, action, updated_at, r_client)) = detect_request_conflict(
                req_ref,
                &expected,
                &snapshot,
                meta.as_ref(),
                &actor_email,
                client_id.as_deref(),
            ) {
                let latest = encoded_before.as_deref().and_then(|b| decode_snapshot(b).ok());
                return Err(encode_conflict_error(
                    &email,
                    &action,
                    updated_at,
                    Some(&request_id),
                    req_ref["name"].as_str(),
                    true,
                    r_client.as_deref(),
                    latest,
                ));
            }
        }
        {
            let (before, rest) = snapshot["requests"]
                .as_array_mut()
                .ok_or("Invalid online collection.")?
                .split_at_mut(pos);
            let _ = before;
            let req_mut = &mut rest[0];
            // Mutate request + snapshot metadata separately via clone to satisfy borrow checker
            let mut req_clone = req_mut.clone();
            let mut snap_meta_only = json!({});
            apply_online_request_mutation(
                &mut req_clone,
                &mut snap_meta_only,
                &request_id,
                &draft,
                &actor_email,
                action_summary.as_deref(),
                client_id.as_deref(),
                force,
            )?;
            *req_mut = req_clone;
            if let Some(obj) = snap_meta_only.as_object() {
                for (k, v) in obj {
                    snapshot[k] = v.clone();
                }
            }
        }
        let content =
            serde_json::to_vec(&snapshot).map_err(|_| "Could not encode the snapshot.")?;
        if content.len() > MAX_BYTES {
            return Err("The online snapshot exceeds the size limit.".into());
        }

        match store_shared(&firebase, token.as_deref(), &id, &version, &content, None).await? {
            StoreOutcome::Forbidden => {
                return Err("Editing was denied. Ask the owner to run Update collections to give you Editor access.".into());
            }
            StoreOutcome::Conflict => {
                if force && attempt == 0 {
                    continue;
                }
                if let Ok((latest_raw, _, latest_meta)) =
                    load_shared(&firebase, token.as_deref(), &id, owner.as_deref()).await
                {
                    let latest_req = latest_raw["requests"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find(|r| r["id"].as_str() == Some(request_id.as_str()));
                    let (email, action, updated_at, r_client) =
                        extract_remote_actor(latest_req, &latest_raw, latest_meta.as_ref(), None);
                    let latest_pub = serde_json::to_vec(&latest_raw)
                        .ok()
                        .and_then(|b| decode_snapshot(&b).ok());
                    return Err(encode_conflict_error(
                        &email,
                        &action,
                        updated_at,
                        Some(&request_id),
                        latest_req.and_then(|r| r["name"].as_str()).or_else(|| draft["name"].as_str()),
                        latest_req.is_some(),
                        r_client.as_deref(),
                        latest_pub,
                    ));
                }
                return Err("The online collection changed while saving. Refresh it and try again.".into());
            }
            StoreOutcome::Saved => {}
        }
        return decode_snapshot(&content);
    }
    Err("Could not save the online request after conflict retry.".into())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn drive_push_request(
    app: AppHandle,
    login: State<'_, GoogleLogin>,
    writes: State<'_, DriveWrites>,
    firebase: State<'_, crate::firebase::Firebase>,
    request: Value,
    expected_revision: Option<String>,
    action_summary: Option<String>,
    client_id: Option<String>,
    force: Option<bool>,
) -> Result<Value, String> {
    let _guard = writes.0.lock().await;
    let force = force.unwrap_or(false);
    let request_id = request["id"]
        .as_str()
        .ok_or("Invalid request ID.")?
        .to_owned();
    let folder_id = request["folderId"]
        .as_str()
        .ok_or("Invalid folder ID.")?
        .to_owned();
    let (directory, actor_email) = pairing_directory(&app, &firebase).await?;
    let token = login.drive_token().await?;
    let own_uid = firebase.uid().await.ok();
    let http = client()?;
    let (_, pairings) = load_drive_pairings(&http, &token, &directory).await?;
    let matching: Vec<_> = pairings
        .into_iter()
        .filter(|pairing| pairing.folder_ids.iter().any(|id| id == &folder_id))
        .collect();
    if matching.is_empty() {
        return Ok(json!({ "pushed": 0 }));
    }

    let mut pushed = 0usize;
    let mut latest_revision: Option<String> = None;
    let mut latest_at: Option<u64> = None;

    for pairing in matching {
        let Ok(id) = file_id(&pairing.file_id) else {
            continue;
        };
        for attempt in 0..2 {
            let (mut snapshot, version, meta) =
                load_shared(&firebase, Some(&token), &id, own_uid.as_deref()).await?;
            if snapshot["format"] != "postdove-drive-v1" {
                continue;
            }
            let Some(pos) = snapshot["requests"]
                .as_array()
                .into_iter()
                .flatten()
                .position(|item| item["id"].as_str() == Some(request_id.as_str()))
            else {
                break;
            };
            if !force {
                let remote_req = &snapshot["requests"][pos];
                if remote_req["editedOnline"] == true {
                    let fields: Vec<_> = EDITABLE_FIELDS
                        .into_iter()
                        .filter(|&field| {
                            remote_req["onlineEditFields"]
                                .as_array()
                                .is_none_or(|items| items.iter().any(|v| v == field))
                        })
                        .collect();
                    let remote_pub = serde_json::to_vec(&snapshot)
                        .ok()
                        .and_then(|b| decode_snapshot(&b).ok())
                        .and_then(|pub_snap| {
                            pub_snap["requests"]
                                .as_array()
                                .and_then(|arr| arr.iter().find(|r| r["id"] == request_id).cloned())
                        });
                    let remote_rev = remote_pub
                        .as_ref()
                        .map(|pub_req| compute_edit_revision(&id, pub_req, &fields));
                    let (r_email, r_action, r_at, r_client) = extract_remote_actor(
                        Some(remote_req),
                        &snapshot,
                        meta.as_ref(),
                        Some(&pairing.email),
                    );
                    let same_client = client_id
                        .as_deref()
                        .zip(r_client.as_deref())
                        .is_some_and(|(a, b)| a == b);
                    let is_other_edit =
                        !same_client || !r_email.eq_ignore_ascii_case(&actor_email);
                    if is_other_edit && remote_rev.as_deref() != expected_revision.as_deref() {
                        return Err(encode_conflict_error(
                            &r_email,
                            &r_action,
                            r_at,
                            Some(&request_id),
                            remote_req["name"].as_str(),
                            true,
                            r_client.as_deref(),
                            None,
                        ));
                    }
                }
            }
            let draft_payload = json!({
                "name": request["name"],
                "method": request["method"],
                "url": request["url"],
                "headers": request["headers"],
                "params": request["params"],
                "onlineConfig": crate::online::online_config(&request),
            });
            {
                let items = snapshot["requests"]
                    .as_array_mut()
                    .ok_or("Invalid online collection.")?;
                let mut req_clone = items[pos].clone();
                let mut snap_meta = json!({});
                match apply_online_request_mutation(
                    &mut req_clone,
                    &mut snap_meta,
                    &request_id,
                    &draft_payload,
                    &actor_email,
                    action_summary.as_deref(),
                    client_id.as_deref(),
                    true,
                ) {
                    Ok(()) => {
                        items[pos] = req_clone;
                        if let Some(obj) = snap_meta.as_object() {
                            for (k, v) in obj {
                                snapshot[k] = v.clone();
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            let content =
                serde_json::to_vec(&snapshot).map_err(|_| "Could not encode the snapshot.")?;
            if content.len() > MAX_BYTES {
                return Err("The online snapshot exceeds the size limit.".into());
            }
            let outcome = store_shared(
                &firebase,
                Some(&token),
                &id,
                &version,
                &content,
                Some(&pairing.email),
            )
            .await?;
            if matches!(outcome, StoreOutcome::Forbidden) {
                return Err("Could not update the shared collection.".into());
            }
            if matches!(outcome, StoreOutcome::Conflict) {
                if attempt == 0 && force {
                    continue;
                }
                if let Ok((latest_raw, _, latest_meta)) =
                    load_shared(&firebase, Some(&token), &id, own_uid.as_deref()).await
                {
                    let latest_req = latest_raw["requests"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find(|r| r["id"].as_str() == Some(request_id.as_str()));
                    let (email, action, updated_at, r_client) = extract_remote_actor(
                        latest_req,
                        &latest_raw,
                        latest_meta.as_ref(),
                        Some(&pairing.email),
                    );
                    return Err(encode_conflict_error(
                        &email,
                        &action,
                        updated_at,
                        Some(&request_id),
                        latest_req.and_then(|r| r["name"].as_str()),
                        latest_req.is_some(),
                        r_client.as_deref(),
                        None,
                    ));
                }
                return Err("The online collection changed while saving. Try again.".into());
            }
            if let Ok(decoded) = decode_snapshot(&content) {
                if let Some(pub_req) = decoded["requests"]
                    .as_array()
                    .and_then(|arr| arr.iter().find(|r| r["id"] == request_id))
                {
                    latest_revision = Some(compute_edit_revision(&id, pub_req, &EDITABLE_FIELDS));
                    latest_at = pub_req["lastEdit"]["updatedAt"].as_u64();
                }
            }
            pushed += 1;
            break;
        }
    }

    Ok(json!({
        "pushed": pushed,
        "revision": latest_revision,
        "updatedAt": latest_at,
    }))
}

fn picker_config() -> Option<(String, String)> {
    let key = std::env::var("POSTDOVE_GOOGLE_PICKER_KEY")
        .ok()
        .or_else(|| option_env!("POSTDOVE_GOOGLE_PICKER_KEY").map(str::to_owned))?;
    let project = google_client_id()?.split_once('-')?.0.to_owned();
    (!key.trim().is_empty()
        && !project.is_empty()
        && project.bytes().all(|byte| byte.is_ascii_digit()))
    .then_some((key, project))
}

#[tauri::command]
pub fn drive_picker_configured() -> bool {
    picker_config().is_some()
}

#[tauri::command]
pub async fn drive_pick(login: State<'_, GoogleLogin>) -> Result<Option<Value>, String> {
    let (key, project) =
        picker_config().ok_or("Google Picker is not configured for this build.")?;
    let token = login.drive_token().await?;
    let nonce = random_token()?;
    let page_path = format!("/picker/{nonce}");
    let result_path = format!("/selected/{nonce}");
    let data =
        json!({"developerKey":key, "appId":project, "accessToken":token, "resultPath":result_path})
            .to_string()
            .replace('<', "\\u003c");
    let page = include_str!("drive-picker.html")
        .replace("{{NONCE}}", &nonce)
        .replace("{{CONFIG}}", &data);
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|_| "Could not open the local Google Picker.")?;
    let address = listener
        .local_addr()
        .map_err(|_| "Could not determine the local Picker address.")?;
    open::that_detached(format!("http://{address}{page_path}"))
        .map_err(|_| "Could not open Google Picker in the browser.")?;
    let selection = timeout(Duration::from_secs(180), async {
        loop {
            let (mut socket, _) = listener.accept().await.map_err(|_| "Could not receive the Picker result.")?;
            let url = loopback_request(&mut socket).await;
            let path = url.as_ref().map(Url::path);
            let is_result = path == Some(result_path.as_str());
            let is_page = path == Some(page_path.as_str());
            let id = if is_result { url.and_then(|url| {
                url.query_pairs().find(|(key, _)| key == "id").and_then(|(_, id)| file_id(&id).ok())
            }) } else { None };
            let (status, content_type, response) = if is_page {
                ("200 OK", "text/html", page.as_str())
            } else if is_result {
                ("200 OK", "text/plain", "Return to PostDove to see the selected folder.")
            } else {
                ("404 Not Found", "text/plain", "Not found.")
            };
            let reply = format!(
                "HTTP/1.1 {status}\r\nContent-Type: {content_type}; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; base-uri 'none'; frame-ancestors 'none'; script-src 'nonce-{nonce}' https://apis.google.com https://www.gstatic.com; frame-src https://docs.google.com https://apis.google.com; connect-src https://*.googleapis.com https://apis.google.com; style-src 'unsafe-inline'\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{response}",
                response.len()
            );
            let _ = timeout(Duration::from_secs(2), socket.write_all(reply.as_bytes())).await;
            if is_result { return Ok::<_, &str>(id); }
        }
    }).await.map_err(|_| "Google Picker timed out. Try again.")??;
    match selection {
        Some(id) => read_snapshot(&token, &id).await.map(Some),
        None => Ok(None),
    }
}

#[tauri::command]
pub async fn drive_import() -> Result<Option<Value>, String> {
    let Some(file) = rfd::AsyncFileDialog::new()
        .add_filter("PostDove snapshot", &["json"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    use std::io::Read;
    let mut bytes = Vec::new();
    std::fs::File::open(file.path())
        .map_err(|_| "Could not open the snapshot.")?
        .take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Could not read the snapshot.")?;
    decode_snapshot(&bytes).map(Some)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveConnectionCheck {
    pub ok: bool,
    pub drive_connected: bool,
    pub firebase_connected: bool,
    pub email: Option<String>,
    pub latency_ms: u64,
    pub detail: String,
}

#[tauri::command]
pub async fn drive_test_connection(
    login: State<'_, GoogleLogin>,
    firebase: State<'_, crate::firebase::Firebase>,
) -> Result<DriveConnectionCheck, String> {
    let started = std::time::Instant::now();
    let firebase_connected = firebase.account().await.is_ok();
    let token = match login.drive_token().await {
        Ok(t) => t,
        Err(err) => {
            return Ok(DriveConnectionCheck {
                ok: false,
                drive_connected: false,
                firebase_connected,
                email: login.email().await,
                latency_ms: started.elapsed().as_millis() as u64,
                detail: err,
            });
        }
    };

    let response = client()?
        .get("https://www.googleapis.com/drive/v3/about")
        .bearer_auth(&token)
        .query(&[("fields", "user(emailAddress)")])
        .send()
        .await
        .map_err(|e| format!("Google Drive API unreachable: {e}"))?;
    let about: Value = read_json(response, 32_000).await?;
    let email = about["user"]["emailAddress"]
        .as_str()
        .map(str::to_owned)
        .or(login.email().await);
    let latency_ms = started.elapsed().as_millis() as u64;
    Ok(DriveConnectionCheck {
        ok: firebase_connected,
        drive_connected: true,
        firebase_connected,
        email: email.clone(),
        latency_ms,
        detail: if firebase_connected {
            format!(
                "Google Drive & Firebase connected ({}) in {latency_ms} ms.",
                email.as_deref().unwrap_or("verified")
            )
        } else {
            "Google Drive reachable, but Firebase session is not active. Reconnect Google Drive."
                .into()
        },
    })
}

#[tauri::command]
pub fn drive_open_in_browser(link: String) -> Result<(), String> {
    let id = file_id(&link)?;
    open::that_detached(format!("https://drive.google.com/file/d/{id}/view"))
        .map_err(|_| "Could not open Google Drive in the browser.".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveSharedMedia {
    pub file_id: String,
    pub link: String,
}

const OFFLOAD_MEDIA_THRESHOLD_CHARS: usize = 200_000;

async fn upload_media_bytes_to_drive(
    http: &Client,
    token: &str,
    folder_id: &str,
    name: &str,
    mime: &str,
    bytes: &[u8],
) -> Result<String, String> {
    let safe_name = name.trim();
    let file_name = if safe_name.is_empty() {
        "postdove-evidence"
    } else {
        safe_name
    };
    let metadata = json!({
        "name": file_name,
        "mimeType": mime,
        "parents": [folder_id]
    });

    let mut entropy = [0u8; 16];
    getrandom::fill(&mut entropy).map_err(|_| "Could not prepare the upload.")?;
    let boundary = format!("postdove_media_{:x}", u128::from_be_bytes(entropy));
    let mut body = format!(
        "--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{metadata}\r\n--{boundary}\r\nContent-Type: {mime}\r\n\r\n"
    )
    .into_bytes();
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let upload_res = http
        .post(UPLOAD)
        .bearer_auth(token)
        .query(&[("uploadType", "multipart"), ("fields", "id")])
        .header(
            "Content-Type",
            format!("multipart/related; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .map_err(|_| "Could not upload evidence to Google Drive.")?;
    file_id(&read_json::<File>(upload_res, 32_000).await?.id)
}

async fn offload_media_list(
    http: &Client,
    token: &str,
    cached_folder: &mut Option<String>,
    media_cache: &DriveMediaCache,
    list: &mut Vec<Value>,
) -> Result<(), String> {
    for item in list.iter_mut() {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        let data_url = obj
            .get("dataUrl")
            .and_then(Value::as_str)
            .unwrap_or("");
        if data_url.len() <= OFFLOAD_MEDIA_THRESHOLD_CHARS {
            continue;
        }
        let existing_id = obj
            .get("driveFileId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned);
        if existing_id.is_some() {
            obj.insert("dataUrl".into(), Value::String(String::new()));
            continue;
        }
        let Ok((mime, bytes)) = parse_media_data_url(data_url) else {
            continue;
        };
        let digest = format!("{:x}", Sha256::digest(&bytes));
        let cached_id = media_cache.0.lock().await.get(&digest).cloned();
        let file_id_str = if let Some(id) = cached_id {
            id
        } else {
            let folder_id = match cached_folder.as_deref() {
                Some(id) => id.to_owned(),
                None => {
                    let id = evidence_folder(http, token).await?;
                    *cached_folder = Some(id.clone());
                    id
                }
            };
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("postdove-evidence");
            let uploaded =
                upload_media_bytes_to_drive(http, token, &folder_id, name, &mime, &bytes).await?;
            media_cache.0.lock().await.insert(digest, uploaded.clone());
            uploaded
        };
        obj.insert("driveFileId".into(), Value::String(file_id_str));
        obj.entry("mimeType".to_owned())
            .or_insert_with(|| Value::String(mime));
        obj.insert("dataUrl".into(), Value::String(String::new()));
    }
    Ok(())
}

async fn offload_workspace_media(
    http: &Client,
    token: &str,
    media_cache: &DriveMediaCache,
    workspace: &mut Value,
) -> Result<(), String> {
    let mut cached_folder: Option<String> = None;
    if let Some(scenarios) = workspace
        .get_mut("testScenarios")
        .and_then(Value::as_array_mut)
    {
        for scn in scenarios.iter_mut() {
            if let Some(imgs) = scn.get_mut("evidenceImages").and_then(Value::as_array_mut) {
                offload_media_list(http, token, &mut cached_folder, media_cache, imgs).await?;
            }
            if let Some(atts) = scn.get_mut("attachments").and_then(Value::as_array_mut) {
                offload_media_list(http, token, &mut cached_folder, media_cache, atts).await?;
            }
        }
    }
    if let Some(runs) = workspace
        .get_mut("testRuns")
        .and_then(Value::as_array_mut)
    {
        for run in runs.iter_mut() {
            if let Some(results) = run.get_mut("results").and_then(Value::as_array_mut) {
                for res in results.iter_mut() {
                    if let Some(imgs) = res.get_mut("evidenceImages").and_then(Value::as_array_mut) {
                        offload_media_list(http, token, &mut cached_folder, media_cache, imgs)
                            .await?;
                    }
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn drive_read_media(
    file_id_arg: String,
    mime_type: Option<String>,
    login: State<'_, GoogleLogin>,
) -> Result<String, String> {
    let id = file_id(&file_id_arg)?;
    let token = login.drive_token().await?;
    let http = drive_client()?;
    let response = http
        .get(format!("{FILES}/{id}"))
        .bearer_auth(&token)
        .query(&[("alt", "media")])
        .send()
        .await
        .map_err(|_| "Could not download media from Google Drive.")?;
    let header_mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(';').next().unwrap_or("").trim().to_owned())
        .filter(|s| !s.is_empty());
    let bytes = read_body(response, WORKSPACE_LIMIT).await?;
    let mime = mime_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or(header_mime)
        .unwrap_or_else(|| "application/octet-stream".to_owned());
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(&bytes)))
}

fn parse_media_data_url(data_url: &str) -> Result<(String, Vec<u8>), String> {
    const MAX_SHARE_MEDIA_BYTES: usize = 20 * 1024 * 1024;
    let rest = data_url
        .strip_prefix("data:")
        .ok_or_else(|| "Invalid media data URL.".to_owned())?;
    let (meta, payload) = rest
        .split_once(',')
        .ok_or_else(|| "Malformed media data URL.".to_owned())?;
    if !meta.ends_with(";base64") {
        return Err("Only base64 media data URLs can be uploaded to Google Drive.".into());
    }
    let mime = meta
        .strip_suffix(";base64")
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .unwrap_or("application/octet-stream")
        .to_owned();
    let bytes = STANDARD
        .decode(payload.trim())
        .map_err(|_| "Could not decode media bytes.".to_owned())?;
    if bytes.len() > MAX_SHARE_MEDIA_BYTES {
        return Err("Media exceeds the 20 MiB Drive upload limit.".into());
    }
    Ok((mime, bytes))
}

async fn evidence_folder(http: &Client, token: &str) -> Result<String, String> {
    let root = file_id(&root_folder(http, token).await?)?;
    let query = format!(
        "trashed = false and '{root}' in parents and 'me' in owners and mimeType = 'application/vnd.google-apps.folder' and appProperties has {{ key='postdove' and value='evidence-v1' }}"
    );
    if let Some(folder) = find_file(http, token, &query).await? {
        return file_id(&folder.id);
    }
    let response = http
        .post(FILES)
        .bearer_auth(token)
        .query(&[("fields", "id")])
        .json(&json!({
            "name": "PostDove Evidence",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": [root],
            "appProperties": { "postdove": "evidence-v1" }
        }))
        .send()
        .await
        .map_err(|_| "Could not create PostDove Evidence folder in Google Drive.")?;
    file_id(&read_json::<File>(response, 32_000).await?.id)
}

#[tauri::command]
pub async fn drive_share_media(
    name: String,
    data_url: String,
    existing_file_id: Option<String>,
    login: State<'_, GoogleLogin>,
) -> Result<DriveSharedMedia, String> {
    let token = login.drive_token().await?;
    let http = drive_client()?;
    let uploaded_id = if let Some(id) = existing_file_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        file_id(id)?
    } else {
        let (mime, bytes) = parse_media_data_url(&data_url)?;
        let folder_id = evidence_folder(&http, &token).await?;
        upload_media_bytes_to_drive(&http, &token, &folder_id, &name, &mime, &bytes).await?
    };

    let perm_res = http
        .post(format!("{FILES}/{uploaded_id}/permissions"))
        .bearer_auth(&token)
        .json(&json!({
            "type": "anyone",
            "role": "reader"
        }))
        .send()
        .await
        .map_err(|_| "Uploaded file, but could not enable link sharing on Google Drive.")?;
    if !perm_res.status().is_success() {
        let status = perm_res.status();
        let detail_bytes = read_body(perm_res, 8_000).await.unwrap_or_default();
        let detail = String::from_utf8_lossy(&detail_bytes);
        return Err(format!(
            "Uploaded file, but Google Drive refused link sharing ({status}): {detail}"
        ));
    }

    Ok(DriveSharedMedia {
        link: format!("https://drive.google.com/file/d/{uploaded_id}/view"),
        file_id: uploaded_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_links_only_accept_the_expected_hosts_and_a_valid_id() {
        let id = "12345678-Abc_x";
        assert_eq!(file_id(id).unwrap(), id);
        assert_eq!(
            file_id(&format!("https://drive.google.com/file/d/{id}/view")).unwrap(),
            id
        );
        assert_eq!(
            file_id(&format!(
                "https://fiansyahm31125.github.io/postdove/share.html#file={id}"
            ))
            .unwrap(),
            id
        );
        for invalid in [
            "https://drive.google.com.example/file/d/12345678/view",
            "http://drive.google.com/file/d/12345678/view",
            "https://drive.google.com/file/d/12345678%2Fextra/view",
            "../snapshots",
        ] {
            assert!(file_id(invalid).is_err());
        }
    }

    #[test]
    fn imported_snapshot_keeps_multiple_shared_folders_and_only_public_fields() {
        let file = json!({
            "format":"postdove-drive-v1",
            "folders":[
                {"id":"visible","name":"Shared","env":"private-value"},
                {"id":"nested","name":"Shared child","desktopParent":"visible"}
            ],
            "requests":[{
                "id":"r","name":"Sample","folderId":"visible","method":"GET",
                "url":"https://user:secret@example.com/test?key=private-value",
                "headers":["Accept"],"parameters":["key"],
                "bodyContent":"private-value"
            },{
                "id":"other","name":"Private folder request","folderId":"other","method":"GET"
            }]
        });
        let public = decode_snapshot(&serde_json::to_vec(&file).unwrap()).unwrap();
        assert_eq!(public["folders"].as_array().unwrap().len(), 2);
        assert_eq!(public["folders"][1]["desktopParent"], "visible");
        assert_eq!(public["requests"].as_array().unwrap().len(), 1);
        assert_eq!(public["requests"][0]["url"], "https://example.com/test");
        assert_eq!(public["requests"][0]["headers"], json!(["Accept"]));
        assert!(!public.to_string().contains("private-value"));
    }

    #[test]
    fn request_conflict_reports_other_user_email_and_action_and_force_rewrites() {
        let expected = json!({
            "id": "r1",
            "name": "Get Users",
            "method": "GET",
            "url": "https://api.example.com/users",
            "headers": ["Accept"],
            "parameters": []
        });
        let mut remote_req = json!({
            "id": "r1",
            "folderId": "col1",
            "name": "Get Users v2",
            "method": "GET",
            "url": "https://api.example.com/v2/users",
            "headers": ["Accept", "Authorization"],
            "parameters": [],
            "editedOnline": true,
            "onlineEditFields": ["name", "url"],
            "onlineEditBy": "teammate@example.com",
            "onlineEditAction": "Edited GET \"Get Users v2\" (name, url)",
            "onlineEditAt": 1730000001000u64,
            "onlineEditClientId": "pc-teammate"
        });
        let snapshot = json!({
            "format": "postdove-drive-v1",
            "folders": [{"id": "col1", "name": "Users"}],
            "requests": [remote_req]
        });

        let conflict = detect_request_conflict(
            &remote_req,
            &expected,
            &snapshot,
            None,
            "me@example.com",
            Some("pc-mine"),
        )
        .expect("should detect conflict with teammate update");
        assert_eq!(conflict.0, "teammate@example.com");
        assert_eq!(conflict.1, "Edited GET \"Get Users v2\" (name, url)");

        // Same author + client ID should not trigger timestamp-only conflict when unchanged
        let same_user_conflict = detect_request_conflict(
            &remote_req,
            &remote_req,
            &snapshot,
            None,
            "teammate@example.com",
            Some("pc-teammate"),
        );
        assert!(same_user_conflict.is_none());

        // Forced rewrite replaces remote changes with local draft and updates attribution
        let mut snap_meta = json!({});
        let my_draft = json!({
            "name": "My Overwrite",
            "method": "POST",
            "url": "https://api.example.com/users/bulk",
            "headers": [{"key": "Content-Type", "enabled": true}],
            "params": []
        });
        apply_online_request_mutation(
            &mut remote_req,
            &mut snap_meta,
            "r1",
            &my_draft,
            "me@example.com",
            Some("Overwrote teammate changes"),
            Some("pc-mine"),
            true,
        )
        .expect("force rewrite should succeed");

        assert_eq!(remote_req["name"], "My Overwrite");
        assert_eq!(remote_req["method"], "POST");
        assert_eq!(remote_req["url"], "https://api.example.com/users/bulk");
        assert_eq!(remote_req["onlineEditBy"], "me@example.com");
        assert_eq!(remote_req["onlineEditAction"], "Overwrote teammate changes");
        assert_eq!(remote_req["onlineEditClientId"], "pc-mine");
        assert_eq!(snap_meta["snapshotUpdatedBy"], "me@example.com");
    }

    #[test]
    fn pairing_conflict_detects_remote_collaborator_changes() {
        let prior = json!({
            "format": "postdove-drive-v1",
            "folders": [{"id": "col1", "name": "API"}],
            "requests": [{
                "id": "r1",
                "folderId": "col1",
                "name": "List Orders",
                "method": "GET",
                "url": "https://api.example.com/orders",
                "headers": [],
                "parameters": [],
                "editedOnline": true,
                "onlineEditBy": "bob@example.com",
                "onlineEditAction": "Edited GET \"List Orders\" (url)",
                "onlineEditAt": 200u64,
                "onlineEditClientId": "bob-pc"
            }]
        });
        let owner_snapshot = json!({
            "folders": [{"id": "col1", "name": "API"}],
            "requests": [{
                "id": "r1",
                "folderId": "col1",
                "name": "List Orders Local",
                "method": "GET",
                "url": "https://api.example.com/v3/orders",
                "headers": [],
                "parameters": []
            }]
        });

        let err = find_pairing_conflict(
            &prior,
            &owner_snapshot,
            None,
            "owner@example.com",
            Some("owner-pc"),
            None,
            Some("bob@example.com"),
        )
        .expect("should return structured conflict error");
        let parsed: Value = serde_json::from_str(err.strip_prefix("ONLINE_CONFLICT:").unwrap()).unwrap();
        assert_eq!(parsed["email"], "bob@example.com");
        assert_eq!(parsed["action"], "Edited GET \"List Orders\" (url)");
        assert_eq!(parsed["canOverwrite"], true);
    }

    #[test]
    fn parse_media_data_url_extracts_mime_and_bytes() {
        let (mime, bytes) = parse_media_data_url("data:video/webm;base64,GkXfo59ChoEB").unwrap();
        assert_eq!(mime, "video/webm");
        assert_eq!(bytes, vec![0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81, 0x01]);
        assert!(parse_media_data_url("https://example.com/a.webm").is_err());
        assert!(parse_media_data_url("data:text/plain,hello").is_err());
    }
}
