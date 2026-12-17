use crate::online::{client, read_json};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use tauri::State;
use tokio::sync::Mutex;

#[derive(Default)]
pub struct Firebase {
    session: Mutex<Option<Session>>,
    signed_in: AtomicBool,
}

pub(crate) struct Session {
    uid: String,
    email: String,
    id_token: String,
    refresh_token: String,
    expires: Instant,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignIn {
    local_id: String,
    email: String,
    email_verified: bool,
    id_token: String,
    refresh_token: String,
    expires_in: String,
}

fn config() -> Result<(String, String), String> {
    let key = std::env::var("POSTDOVE_FIREBASE_API_KEY")
        .ok()
        .or_else(|| option_env!("POSTDOVE_FIREBASE_API_KEY").map(str::to_owned));
    let project = std::env::var("POSTDOVE_FIREBASE_PROJECT_ID")
        .ok()
        .or_else(|| option_env!("POSTDOVE_FIREBASE_PROJECT_ID").map(str::to_owned));
    match (key, project) {
        (Some(key), Some(project)) if !key.is_empty() && !project.is_empty()
            && project.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') => Ok((key, project)),
        _ => Err("Firebase is not configured. Set POSTDOVE_FIREBASE_API_KEY and POSTDOVE_FIREBASE_PROJECT_ID.".into()),
    }
}

pub(crate) fn ensure_configured() -> Result<(), String> {
    config().map(|_| ())
}

fn expiry(value: &str) -> Instant {
    Instant::now()
        + Duration::from_secs(
            value
                .parse::<u64>()
                .unwrap_or(3600)
                .clamp(1, 3600)
                .saturating_sub(60),
        )
}

impl Firebase {
    pub(crate) fn signed_in(&self) -> bool {
        self.signed_in.load(Ordering::Acquire)
    }

    pub(crate) async fn clear(&self) {
        self.signed_in.store(false, Ordering::Release);
        *self.session.lock().await = None;
        self.signed_in.store(false, Ordering::Release);
    }

    pub(crate) async fn authenticate(
        &self,
        google_id_token: &str,
        email: &str,
        connecting_drive: bool,
    ) -> Result<(), String> {
        let (key, _) = config()?;
        let mut active = self.session.lock().await;
        if connecting_drive
            && active
                .as_ref()
                .is_none_or(|s| !s.email.eq_ignore_ascii_case(email))
        {
            return Err("Connect Google Drive using the same Google account you used to sign in to PostDove.".into());
        }
        let body = Url::parse("https://localhost/")
            .unwrap()
            .query_pairs_mut()
            .append_pair("id_token", google_id_token)
            .append_pair("providerId", "google.com")
            .finish()
            .query()
            .unwrap()
            .to_owned();
        let response = client()?
            .post("https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp")
            .query(&[("key", key)])
            .json(&json!({
                "postBody": body, "requestUri": "http://localhost", "returnSecureToken": true
            }))
            .send()
            .await
            .map_err(|_| "Could not contact Firebase Authentication.")?;
        let signed: SignIn = read_json(response, 100_000)
            .await
            .map_err(|error| format!("Firebase sign-in failed: {error}"))?;
        if !signed.email_verified
            || !signed.email.eq_ignore_ascii_case(email)
            || signed.local_id.is_empty()
        {
            return Err("Firebase did not verify this Google account.".into());
        }
        *active = Some(Session {
            uid: signed.local_id,
            email: signed.email.to_lowercase(),
            id_token: signed.id_token,
            refresh_token: signed.refresh_token,
            expires: expiry(&signed.expires_in),
        });
        self.signed_in.store(true, Ordering::Release);
        Ok(())
    }

    pub(crate) async fn account(&self) -> Result<(String, String), String> {
        let active = self.session.lock().await;
        let session = active.as_ref().ok_or("Sign in to PostDove first.")?;
        Ok((session.uid.clone(), session.email.clone()))
    }

    pub(crate) async fn export_session(&self) -> Option<(String, String, String)> {
        let active = self.session.lock().await;
        active
            .as_ref()
            .map(|s| (s.uid.clone(), s.email.clone(), s.refresh_token.clone()))
    }

    pub(crate) async fn restore_session(
        &self,
        uid: String,
        email: String,
        refresh_token: String,
    ) -> Result<String, String> {
        let (key, _) = config()?;
        let response = client()?
            .post("https://securetoken.googleapis.com/v1/token")
            .query(&[("key", key)])
            .form(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh_token.as_str()),
            ])
            .send()
            .await
            .map_err(|_| "Could not refresh the Firebase session.")?;
        let value: Value = read_json(response, 100_000).await?;
        let id = value["id_token"]
            .as_str()
            .ok_or("Firebase did not return a session token.")?;
        let next_refresh = value["refresh_token"]
            .as_str()
            .unwrap_or(&refresh_token)
            .to_owned();
        let expires = expiry(value["expires_in"].as_str().unwrap_or("3600"));
        let mut active = self.session.lock().await;
        *active = Some(Session {
            uid,
            email: email.to_lowercase(),
            id_token: id.to_owned(),
            refresh_token: next_refresh.clone(),
            expires,
        });
        self.signed_in.store(true, Ordering::Release);
        Ok(next_refresh)
    }

    async fn credentials(&self) -> Result<(String, String, String), String> {
        let mut active = self.session.lock().await;
        let session = active.as_mut().ok_or("Sign in to PostDove first.")?;
        if session.expires <= Instant::now() {
            let (key, _) = config()?;
            let response = client()?
                .post("https://securetoken.googleapis.com/v1/token")
                .query(&[("key", key)])
                .form(&[
                    ("grant_type", "refresh_token"),
                    ("refresh_token", &session.refresh_token),
                ])
                .send()
                .await
                .map_err(|_| "Could not refresh the Firebase session.")?;
            let value: Value = read_json(response, 100_000).await?;
            let id = value["id_token"]
                .as_str()
                .ok_or("Firebase did not return a session token.")?;
            let refresh = value["refresh_token"]
                .as_str()
                .ok_or("Firebase did not return a refresh token.")?;
            session.id_token = id.to_owned();
            session.refresh_token = refresh.to_owned();
            session.expires = expiry(value["expires_in"].as_str().unwrap_or("3600"));
        }
        Ok((
            session.uid.clone(),
            session.email.clone(),
            session.id_token.clone(),
        ))
    }
}

fn endpoint() -> Result<String, String> {
    let (_, project) = config()?;
    Ok(format!(
        "https://firestore.googleapis.com/v1/projects/{project}/databases/(default)/documents"
    ))
}

#[derive(Serialize)]
pub struct Invitation {
    id: String,
    sender: String,
    link: String,
    created_at: String,
    accepted: bool,
    #[serde(skip)]
    sender_uid: String,
}

fn invitation_id(uid: &str, recipient: &str, file: &str) -> String {
    format!("{:x}", Sha256::digest(format!("{uid}:{recipient}:{file}")))
}

pub(crate) async fn withdraw(firebase: &Firebase, recipient: &str, file: &str) -> Result<(), String> {
    let (uid, _, token) = firebase.credentials().await?;
    let response = client()?
        .delete(invitation_path(&invitation_id(&uid, recipient, file))?)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| "Could not withdraw the PostDove invitation.")?;
    if response.status().is_success() || response.status() == reqwest::StatusCode::NOT_FOUND {
        Ok(())
    } else {
        Err("Drive access was removed, but the PostDove invitation could not be withdrawn.".into())
    }
}

pub(crate) async fn notify(firebase: &Firebase, recipient: &str, file: &str) -> Result<(), String> {
    let (uid, email, token) = firebase.credentials().await?;
    let recipient = recipient.trim().to_lowercase();
    let link = format!("https://drive.google.com/file/d/{file}/view");
    let id = invitation_id(&uid, &recipient, file);
    let response = client()?
        .post(format!("{}/invitations", endpoint()?))
        .query(&[("documentId", id)])
        .bearer_auth(token)
        .json(&json!({"fields":{
            "senderUid":{"stringValue":uid},
            "sender":{"stringValue":email},
            "recipient":{"stringValue":recipient},
            "link":{"stringValue":link}
        }}))
        .send()
        .await
        .map_err(|_| "Could not send the PostDove notification.")?;
    if response.status() == reqwest::StatusCode::CONFLICT {
        return Ok(());
    }
    let _: Value = read_json(response, 100_000).await?;
    Ok(())
}

#[tauri::command]
pub async fn firebase_invitations(
    firebase: State<'_, Firebase>,
) -> Result<Vec<Invitation>, String> {
    list_invitations(&firebase).await
}

async fn list_invitations(firebase: &Firebase) -> Result<Vec<Invitation>, String> {
    let (_, recipient, token) = firebase.credentials().await?;
    let response = client()?.post(format!("{}:runQuery", endpoint()?)).bearer_auth(token)
        .json(&json!({"structuredQuery":{
            "from":[{"collectionId":"invitations"}],
            "where":{"fieldFilter":{"field":{"fieldPath":"recipient"},"op":"EQUAL","value":{"stringValue":recipient}}},
            "limit":50
        }})).send().await.map_err(|_| "Could not load PostDove invitations.")?;
    let rows: Vec<Value> = read_json(response, 400_000).await?;
    let mut invitations: Vec<_> = rows
        .iter()
        .filter_map(|row| {
            let doc = &row["document"];
            Some(Invitation {
                id: doc["name"].as_str()?.rsplit('/').next()?.to_owned(),
                sender: doc["fields"]["sender"]["stringValue"].as_str()?.to_owned(),
                link: doc["fields"]["link"]["stringValue"].as_str()?.to_owned(),
                created_at: doc["createTime"].as_str()?.to_owned(),
                accepted: doc["fields"]["accepted"]["booleanValue"]
                    .as_bool()
                    .unwrap_or(false),
                sender_uid: doc["fields"]["senderUid"]["stringValue"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
            })
        })
        .collect();
    invitations.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(invitations)
}

fn invitation_path(id: &str) -> Result<String, String> {
    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid invitation ID.".into());
    }
    Ok(format!("{}/invitations/{id}", endpoint()?))
}

#[tauri::command]
pub async fn firebase_accept(firebase: State<'_, Firebase>, id: String) -> Result<(), String> {
    let path = invitation_path(&id)?;
    let (_, _, token) = firebase.credentials().await?;
    let response = client()?
        .patch(path)
        .query(&[
            ("updateMask.fieldPaths", "accepted"),
            ("currentDocument.exists", "true"),
        ])
        .bearer_auth(token)
        .json(&json!({"fields":{"accepted":{"booleanValue":true}}}))
        .send()
        .await
        .map_err(|_| "Could not accept the invitation.")?;
    let _: Value = read_json(response, 100_000).await?;
    Ok(())
}

#[tauri::command]
pub async fn firebase_dismiss(firebase: State<'_, Firebase>, id: String) -> Result<(), String> {
    let path = invitation_path(&id)?;
    let (_, _, token) = firebase.credentials().await?;
    let response = client()?
        .delete(path)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| "Could not dismiss the invitation.")?;
    let _: Value = read_json(response, 100_000).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Shared-collection relay.
//
// Google only lets an app read another person's Drive file after a per-file
// approval (Google Picker) or with the restricted full-Drive scope (which shows
// the "unverified app" warning). To let invited collaborators open shared
// collections with neither, the owner also stores each shared snapshot in
// Firestore at `shares/{ownerUid}_{fileId}`. Security rules only let the owner
// and the invited recipient read it; the recipient may only replace the
// snapshot. Drive stays the owner's own backup copy.
// ---------------------------------------------------------------------------

pub(crate) struct RelayDoc {
    pub snapshot: Value,
    pub update_time: String,
    pub updated_by: Option<String>,
}

pub(crate) enum RelayWrite {
    Saved,
    Conflict,
    Denied,
}

fn valid_file_id(id: &str) -> bool {
    (8..=160).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn valid_uid(uid: &str) -> bool {
    !uid.is_empty() && uid.len() <= 128 && uid.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn share_path(owner_uid: &str, file_id: &str) -> Result<String, String> {
    if !valid_uid(owner_uid) || !valid_file_id(file_id) {
        return Err("Invalid shared collection reference.".into());
    }
    Ok(format!("{}/shares/{owner_uid}_{file_id}", endpoint()?))
}

impl Firebase {
    pub(crate) async fn uid(&self) -> Result<String, String> {
        Ok(self.account().await?.0)
    }
}

/// Owner UID of a shared snapshot: the sender of an invitation addressed to
/// this account for that file, or this account itself (its own share).
pub(crate) async fn relay_owner(firebase: &Firebase, file_id: &str) -> Option<String> {
    let link = format!("https://drive.google.com/file/d/{file_id}/view");
    if let Ok(invitations) = list_invitations(firebase).await {
        if let Some(found) = invitations
            .iter()
            .find(|invitation| invitation.link == link && valid_uid(&invitation.sender_uid))
        {
            return Some(found.sender_uid.clone());
        }
    }
    firebase.uid().await.ok()
}

pub(crate) async fn relay_get(
    firebase: &Firebase,
    owner_uid: &str,
    file_id: &str,
) -> Result<Option<RelayDoc>, String> {
    let path = share_path(owner_uid, file_id)?;
    let (_, _, token) = firebase.credentials().await?;
    let response = client()?
        .get(path)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| "Could not reach the PostDove sharing service.")?;
    // Missing, or rules not deployed / not a member: let callers fall back to Drive.
    if matches!(
        response.status(),
        reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::FORBIDDEN
    ) {
        return Ok(None);
    }
    let doc: Value = read_json(response, 4_000_000).await?;
    let raw = doc["fields"]["snapshot"]["stringValue"]
        .as_str()
        .ok_or("The shared collection is empty.")?;
    let snapshot = serde_json::from_str(raw).map_err(|_| "The shared collection is damaged.")?;
    Ok(Some(RelayDoc {
        snapshot,
        update_time: doc["updateTime"].as_str().unwrap_or_default().to_owned(),
        updated_by: doc["fields"]["updatedBy"]["stringValue"]
            .as_str()
            .map(str::to_owned),
    }))
}

/// Write a snapshot. The owner (`recipient` = Some) writes the whole document
/// and may create it; a recipient (`recipient` = None) only replaces the
/// snapshot. `expected` guards against overwriting a newer version.
pub(crate) async fn relay_put(
    firebase: &Firebase,
    owner_uid: &str,
    file_id: &str,
    recipient: Option<&str>,
    content: &str,
    expected: Option<&str>,
) -> Result<RelayWrite, String> {
    let path = share_path(owner_uid, file_id)?;
    let (uid, email, token) = firebase.credentials().await?;
    let mut fields = json!({
        "snapshot": {"stringValue": content},
        "updatedBy": {"stringValue": email},
    });
    let mut query: Vec<(&str, String)> = Vec::new();
    match recipient {
        Some(recipient) => {
            if uid != owner_uid {
                return Err("Only the owner can publish this shared collection.".into());
            }
            fields["ownerUid"] = json!({"stringValue": uid});
            fields["owner"] = json!({"stringValue": email});
            fields["recipient"] = json!({"stringValue": recipient.trim().to_lowercase()});
            fields["fileId"] = json!({"stringValue": file_id});
        }
        None => {
            query.push(("updateMask.fieldPaths", "snapshot".into()));
            query.push(("updateMask.fieldPaths", "updatedBy".into()));
        }
    }
    if let Some(expected) = expected.filter(|value| !value.is_empty()) {
        query.push(("currentDocument.updateTime", expected.to_owned()));
    }
    let response = client()?
        .patch(path)
        .query(&query)
        .bearer_auth(token)
        .json(&json!({ "fields": fields }))
        .send()
        .await
        .map_err(|_| "Could not save to the PostDove sharing service.")?;
    let status = response.status();
    if status == reqwest::StatusCode::FORBIDDEN {
        return Ok(RelayWrite::Denied);
    }
    if status == reqwest::StatusCode::CONFLICT
        || status == reqwest::StatusCode::NOT_FOUND
        || status == reqwest::StatusCode::BAD_REQUEST
    {
        let body = response.text().await.unwrap_or_default();
        if status != reqwest::StatusCode::BAD_REQUEST || body.contains("FAILED_PRECONDITION") {
            return Ok(RelayWrite::Conflict);
        }
        return Err("The PostDove sharing service rejected the shared collection.".into());
    }
    let _: Value = read_json(response, 4_000_000).await?;
    Ok(RelayWrite::Saved)
}

pub(crate) async fn relay_delete(firebase: &Firebase, file_id: &str) -> Result<(), String> {
    let uid = firebase.uid().await?;
    let path = share_path(&uid, file_id)?;
    let (_, _, token) = firebase.credentials().await?;
    let response = client()?
        .delete(path)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| "Could not remove the shared collection.")?;
    if response.status().is_success()
        || matches!(
            response.status(),
            reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::FORBIDDEN
        )
    {
        Ok(())
    } else {
        Err("Drive access was removed, but the shared copy could not be deleted.".into())
    }
}

#[cfg(test)]
mod relay_tests {
    use super::*;

    #[test]
    fn share_references_are_validated() {
        assert!(valid_file_id("1AbC-def_GHIjk"));
        assert!(!valid_file_id("short"));
        assert!(!valid_file_id("has/slash/inside"));
        assert!(valid_uid("aZ09xyz"));
        assert!(!valid_uid("bad_uid"));
        assert!(!valid_uid(""));
    }
}
