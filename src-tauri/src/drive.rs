use crate::online::{
    GoogleLogin, MAX_BYTES, client, decode_snapshot, google_client_id, loopback_request,
    random_token, read_body, read_json,
};
use reqwest::{Client, Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    net::Ipv4Addr,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{AppHandle, Manager, State};
use tokio::{io::AsyncWriteExt, net::TcpListener, sync::Mutex, time::timeout};

const FILES: &str = "https://www.googleapis.com/drive/v3/files";
const UPLOAD: &str = "https://www.googleapis.com/upload/drive/v3/files";
const EDITABLE_FIELDS: [&str; 5] = ["name", "method", "url", "headers", "parameters"];

#[derive(Default)]
pub struct DriveWrites(Mutex<()>);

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

async fn publish_pairing(
    http: &Client,
    token: &str,
    mut snapshot: Value,
    key: &str,
    previous: Option<&str>,
) -> Result<String, String> {
    if let Some(id) = previous {
        let (prior, _) = read_snapshot_file(token, &file_id(id)?).await?;
        let edited = prior["requests"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|request| request["editedOnline"] == true)
            .filter_map(|request| Some((request["id"].as_str()?, request)))
            .collect::<std::collections::HashMap<_, _>>();
        for request in snapshot["requests"].as_array_mut().into_iter().flatten() {
            if let Some(previous) = request["id"].as_str().and_then(|id| edited.get(id)) {
                for field in EDITABLE_FIELDS {
                    request[field] = previous[field].clone();
                }
                request["editedOnline"] = json!(true);
                request["onlineEditFields"] = previous["onlineEditFields"].clone();
                request["onlineEditAt"] = previous["onlineEditAt"].clone();
                let config = crate::online::online_config(&previous["onlineConfig"]);
                if !config.is_empty() {
                    request["onlineConfig"] = Value::Object(config);
                }
            }
        }
    }
    snapshot["format"] = json!("postdove-drive-v1");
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
    upload_json(http, token, method, &endpoint, &metadata, &content, None).await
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
    let upload = http
        .request(method, endpoint)
        .bearer_auth(token)
        .query(&[("uploadType", "multipart"), ("fields", "id")])
        .header(
            "Content-Type",
            format!("multipart/related; boundary={boundary}"),
        );
    let upload = if let Some(etag) = etag {
        upload.header(reqwest::header::IF_MATCH, etag)
    } else {
        upload
    };
    let response = upload
        .body(body)
        .send()
        .await
        .map_err(|_| "Could not save the file to Google Drive.")?;
    if response.status() == StatusCode::PRECONDITION_FAILED {
        return Err("This Drive file changed in another window or computer. Reopen the workspace before saving.".into());
    }
    file_id(&read_json::<File>(response, 32_000).await?.id)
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
    let response = http
        .get(format!("{FILES}/{id}"))
        .bearer_auth(token)
        .query(&[("alt", "media")])
        .send()
        .await
        .map_err(|_| "Could not read the workspace from Google Drive.")?;
    let etag = response.headers().get(reqwest::header::ETAG).cloned();
    let bytes = read_body(response, WORKSPACE_LIMIT).await?;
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
    let file = private_file(&client()?, &token, "workspace-v1").await?;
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
    login: State<'_, GoogleLogin>,
    firebase: State<'_, crate::firebase::Firebase>,
    lan: State<'_, std::sync::Arc<crate::lan::Lan>>,
    workspace: Value,
    session: String,
) -> Result<(), String> {
    let mut current = cloud.0.lock().await;
    let (uid, _) = firebase.account().await?;
    let active = current
        .as_mut()
        .filter(|active| active.account == uid && active.nonce == session)
        .ok_or("This window is not connected to the current account's Drive workspace.")?;
    let token = login.drive_token().await?;
    let http = client()?;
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
    let data = json!({"format":"postdove-workspace-v1","workspace":workspace});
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
    let (_, pairings) = load_drive_pairings(&client()?, &token, &directory).await?;
    let mut edits = Vec::new();
    for pairing in pairings {
        let Ok(id) = file_id(&pairing.file_id) else {
            continue;
        };
        let Ok((snapshot, _)) = read_snapshot_file(&token, &id).await else {
            continue;
        };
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
            let stamp = raw["onlineEditAt"].as_u64().unwrap_or(0);
            let content = json!([id, request, fields]).to_string();
            let revision = format!("{stamp:020}-{:x}", Sha256::digest(content));
            edits.push(json!({"request":request,"fields":fields,"revision":revision}));
        }
    }
    Ok(edits)
}

#[tauri::command]
pub async fn drive_share_enabled(
    app: AppHandle,
    login: State<'_, GoogleLogin>,
    writes: State<'_, DriveWrites>,
    firebase: State<'_, crate::firebase::Firebase>,
    email: String,
    workspace: Value,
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
    let snapshot = crate::lan::public_snapshot(&workspace, |folder| folder["lanShared"] == true);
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
    let key = format!("{:x}", Sha256::digest(email.as_bytes()));
    let id = publish_pairing(
        &http,
        &token,
        snapshot,
        &key,
        previous.as_ref().map(|pairing| pairing.file_id.as_str()),
    )
    .await?;
    pairings.retain(|pairing| pairing.email != email);
    pairings.push(OnlinePairing {
        email: email.clone(),
        folder_ids: enabled,
        file_id: id.clone(),
    });
    pairings.sort_by(|a, b| a.email.cmp(&b.email));
    save_drive_pairings(&http, &token, file, &pairings).await?;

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
    pairings.retain(|pairing| pairing.email != email);
    save_drive_pairings(&http, &token, file, &pairings).await
}

#[tauri::command]
pub async fn drive_read(login: State<'_, GoogleLogin>, link: String) -> Result<Value, String> {
    let token = login.drive_token().await?;
    let id = file_id(&link)?;
    read_snapshot(&token, &id).await
}

async fn read_snapshot(token: &str, id: &str) -> Result<Value, String> {
    let (snapshot, _) = read_snapshot_file(token, id).await?;
    decode_snapshot(&serde_json::to_vec(&snapshot).map_err(|_| "Could not encode the snapshot.")?)
}

async fn read_snapshot_file(
    token: &str,
    id: &str,
) -> Result<(Value, Option<reqwest::header::HeaderValue>), String> {
    let response = client()?
        .get(format!("{FILES}/{id}"))
        .bearer_auth(token)
        .query(&[("alt", "media")])
        .send()
        .await
        .map_err(|_| "Could not read the Drive snapshot.")?;
    if matches!(
        response.status(),
        StatusCode::NOT_FOUND | StatusCode::FORBIDDEN
    ) {
        return Err(
            "DRIVE_FILE_ACCESS: Google Drive has not allowed PostDove to read this file.".into(),
        );
    }
    let etag = response.headers().get(reqwest::header::ETAG).cloned();
    let bytes = read_body(response, MAX_BYTES).await?;
    let snapshot =
        serde_json::from_slice(&bytes).map_err(|_| "The file is not a PostDove snapshot.")?;
    Ok((snapshot, etag))
}

#[tauri::command]
pub async fn drive_save_request(
    login: State<'_, GoogleLogin>,
    writes: State<'_, DriveWrites>,
    link: String,
    request_id: String,
    expected: Value,
    draft: Value,
) -> Result<Value, String> {
    let _guard = writes.0.lock().await;
    let id = file_id(&link)?;
    let token = login.drive_token().await?;
    let (mut snapshot, etag) = read_snapshot_file(&token, &id).await?;
    if snapshot["format"] != "postdove-drive-v1" {
        return Err("The file is not a PostDove snapshot.".into());
    }
    let request = snapshot["requests"]
        .as_array_mut()
        .into_iter()
        .flatten()
        .find(|request| request["id"].as_str() == Some(request_id.as_str()))
        .ok_or("This request is no longer in the online collection.")?;
    for field in EDITABLE_FIELDS {
        if request[field] != expected[field] {
            return Err(
                "The online request changed since you started editing. Reopen it before saving."
                    .into(),
            );
        }
    }
    let previous_config = crate::online::online_config(&request["onlineConfig"]);
    if previous_config != crate::online::online_config(&expected["onlineConfig"]) {
        return Err("The online request configuration changed. Reopen it before saving.".into());
    }
    let mut config = previous_config.clone();
    config.extend(crate::online::online_config(&draft["onlineConfig"]));
    let draft = json!({
        "folders": [{"id":"online", "name":"Online"}],
        "requests": [{
            "id": request_id, "folderId":"online",
            "name":draft["name"], "method":draft["method"], "url":draft["url"],
            "headers":draft["headers"], "params":draft["params"],
        }]
    });
    let safe = crate::lan::public_snapshot(&draft, |_| true);
    let edit = safe["requests"].get(0).ok_or("Invalid online request.")?;
    let changed: Vec<_> = EDITABLE_FIELDS
        .into_iter()
        .filter(|&field| request[field] != edit[field])
        .collect();
    if changed.is_empty() && config == previous_config {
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
    if request["editedOnline"] == true && request["onlineEditFields"].is_null() {
        fields = EDITABLE_FIELDS.to_vec();
    }
    for field in changed {
        request[field] = edit[field].clone();
        if !fields.contains(&field) {
            fields.push(field);
        }
    }
    request["editedOnline"] = json!(true);
    request["onlineEditFields"] = json!(fields);
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "Could not determine the edit timestamp.")?
        .as_millis() as u64;
    request["onlineEditAt"] = json!(
        timestamp.max(
            request["onlineEditAt"]
                .as_u64()
                .unwrap_or(0)
                .saturating_add(1)
        )
    );
    let content = serde_json::to_vec(&snapshot).map_err(|_| "Could not encode the snapshot.")?;
    if content.len() > MAX_BYTES {
        return Err("The online snapshot exceeds the size limit.".into());
    }

    let upload = client()?
        .patch(format!("{UPLOAD}/{id}"))
        .bearer_auth(&token)
        .query(&[("uploadType", "media"), ("fields", "id")])
        .header(reqwest::header::CONTENT_TYPE, "application/json");
    let upload = match etag {
        Some(etag) => upload.header(reqwest::header::IF_MATCH, etag),
        None => upload,
    };
    let response = upload
        .body(content.clone())
        .send()
        .await
        .map_err(|_| "Could not save the online request.")?;
    match response.status() {
        StatusCode::FORBIDDEN => return Err("Google Drive denied editing. Ask the owner to run Update collections to upgrade the pairing to Editor access.".into()),
        StatusCode::PRECONDITION_FAILED => return Err("The online collection changed while saving. Refresh it and try again.".into()),
        _ => {}
    }
    let _: File = read_json(response, 32_000).await?;
    decode_snapshot(&content)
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

#[tauri::command]
pub fn drive_open_in_browser(link: String) -> Result<(), String> {
    let id = file_id(&link)?;
    open::that_detached(format!("https://drive.google.com/file/d/{id}/view"))
        .map_err(|_| "Could not open Google Drive in the browser.".into())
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
}
