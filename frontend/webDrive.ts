import type { OnlineLastEdit, OnlineRequestConfig, SharedSnapshot } from './components/LanPanel';
import type { OnlineInvitation, OnlinePairing } from './components/OnlinePanel';
import type { StudioWorkspace } from './main';
import type { ApiRequest, CollectionFolder, GoogleAccountProfile } from './types/api';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const SHARED_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const OAUTH_SCOPES = `${DRIVE_SCOPE} openid email profile`;
const SHARED_OAUTH_SCOPES = `${SHARED_DRIVE_SCOPE} openid email profile`;
const FILES = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const clientId = import.meta.env.VITE_POSTDOVE_GOOGLE_WEB_CLIENT_ID?.trim();
const firebaseApiKey = import.meta.env.VITE_POSTDOVE_FIREBASE_API_KEY?.trim();
const firebaseProjectId = import.meta.env.VITE_POSTDOVE_FIREBASE_PROJECT_ID?.trim();
const owned = "trashed = false and 'me' in owners";
const MAX_SNAPSHOT_BYTES = 750_000;
const EDITABLE_FIELDS = ['name', 'method', 'url', 'headers', 'parameters'] as const;

export const webFirebaseConfigured = Boolean(firebaseApiKey && firebaseProjectId);

type TokenResponse = { access_token?: string; scope?: string; error?: string };
type TokenClient = { requestAccessToken(options: { prompt: string }): void };
type OAuth = {
  initTokenClient(options: {
    client_id: string; scope: string; include_granted_scopes: boolean;
    callback(response: TokenResponse): void; error_callback(): void;
  }): TokenClient;
};

interface WebFirebaseSession {
  uid: string;
  email: string;
  idToken: string;
  refreshToken: string;
  expiresAt: number;
}

interface WebSession {
  token: string;
  id?: string;
  nonce: string;
  baseline: string;
  profile: GoogleAccountProfile | null;
  firebase?: WebFirebaseSession | null;
}

let oauth: OAuth | undefined;
let session: WebSession | undefined;

export const webSignInConfigured = Boolean(clientId);

export function isWebDriveConnected() {
  return Boolean(session?.token);
}

export function getWebProfile(): GoogleAccountProfile | null {
  return session?.profile ?? null;
}

export function prepareWebSignIn(): Promise<void> {
  if (!clientId || oauth) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = () => {
      oauth = (window as Window & { google?: { accounts?: { oauth2?: OAuth } } }).google?.accounts?.oauth2;
      if (oauth) resolve();
      else reject(new Error('Google sign-in could not initialize.'));
    };
    script.onerror = () => reject(new Error('Could not load Google sign-in.'));
    document.head.append(script);
  });
}

function authorize(requiredScope = DRIVE_SCOPE, scopes = OAUTH_SCOPES, prompt = 'select_account'): Promise<string> {
  if (!oauth || !clientId) return Promise.reject(new Error('Google Web OAuth is not ready.'));
  const identity = oauth;
  return new Promise((resolve, reject) => {
    identity.initTokenClient({
      client_id: clientId,
      scope: scopes,
      include_granted_scopes: true,
      callback: response => {
        const granted = response.scope?.split(' ') ?? [];
        if (response.access_token && (granted.includes(requiredScope) || granted.includes(SHARED_DRIVE_SCOPE))) {
          resolve(response.access_token);
        } else {
          reject(new Error(response.error ?? 'Google Drive access was not granted.'));
        }
      },
      error_callback: () => reject(new Error('Google sign-in was closed or blocked.')),
    }).requestAccessToken({ prompt });
  });
}

export async function webAuthorizeSharedAccess(): Promise<GoogleAccountProfile | null> {
  await prepareWebSignIn();
  const token = await authorize(SHARED_DRIVE_SCOPE, SHARED_OAUTH_SCOPES, 'consent');
  const [profile, firebase] = await Promise.all([
    fetchUserProfile(token),
    authenticateWebFirebase(token),
  ]);
  if (session) {
    session.token = token;
    if (profile) session.profile = profile;
    if (firebase) session.firebase = firebase;
  } else {
    session = { token, nonce: crypto.randomUUID(), baseline: '', profile, firebase };
  }
  return session.profile;
}

async function driveFetch(token: string, url: string, options?: RequestInit) {
  const headers = new Headers(options?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(url, { ...options, headers, redirect: 'error' });
  if (response.status === 401) throw new Error('Google Drive session expired. Sign in again.');
  if (response.status === 412) throw new Error('The workspace changed in Drive. Reopen it before saving.');
  if (!response.ok) {
    let detail = '';
    try {
      const errJson = (await response.json()) as { error?: { message?: string } };
      if (errJson?.error?.message) detail = `: ${errJson.error.message}`;
    } catch {
      // ignore body parse failure
    }
    throw new Error(`Google Drive returned HTTP ${response.status}${detail}`);
  }
  return response;
}

async function fetchUserProfile(token: string): Promise<GoogleAccountProfile | null> {
  try {
    const response = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { sub?: string; name?: string; email?: string };
    if (!data.email) return null;
    return {
      sub: data.sub ?? data.email,
      name: data.name ?? null,
      email: data.email.toLowerCase(),
    };
  } catch {
    return null;
  }
}

async function rootFolderId(token: string, createIfMissing = false): Promise<string | null> {
  const folders = new URLSearchParams({
    q: `${owned} and 'root' in parents and mimeType = 'application/vnd.google-apps.folder' and appProperties has { key='postdove' and value='root-v1' }`,
    fields: 'nextPageToken,files(id,shared)',
    pageSize: '2',
  });
  const roots = await (await driveFetch(token, `${FILES}?${folders}`)).json();
  if (roots.nextPageToken || roots.files.length > 1) {
    throw new Error('Multiple PostDove folders were found in Google Drive.');
  }
  const folder = roots.files[0];
  if (folder) {
    if (folder.shared !== false || !/^[\w-]+$/.test(folder.id)) {
      throw new Error('The PostDove folder must be private.');
    }
    return folder.id as string;
  }
  if (!createIfMissing) return null;
  const created = await (await driveFetch(token, `${FILES}?fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'PostDove',
      mimeType: 'application/vnd.google-apps.folder',
      parents: ['root'],
      appProperties: { postdove: 'root-v1' },
    }),
  })).json();
  return created.id as string;
}

async function findPrivateFileId(token: string, tag: string): Promise<string | null> {
  const folder = await rootFolderId(token, false);
  const parents = folder ? `('${folder}' in parents or 'root' in parents)` : "'root' in parents";
  const q = `${owned} and ${parents} and appProperties has { key='postdovePrivate' and value='${tag}' }`;
  const query = new URLSearchParams({ q, fields: 'nextPageToken,files(id,shared,ownedByMe)', pageSize: '2' });
  const data = await (await driveFetch(token, `${FILES}?${query}`)).json();
  if (data.nextPageToken || data.files.length > 1) {
    throw new Error('Multiple private PostDove files matched in Google Drive. Resolve the duplicates in Google Drive.');
  }
  const file = data.files[0];
  if (!file) return null;
  if (!file.ownedByMe || file.shared !== false) {
    throw new Error('The private PostDove file must not be shared.');
  }
  return file.id as string;
}

async function uploadMultipartJson(
  token: string,
  method: 'POST' | 'PATCH',
  endpoint: string,
  metadata: Record<string, unknown>,
  contentText: string,
  etag?: string | null,
) {
  const boundary = `postdove_${crypto.randomUUID().replace(/-/g, '')}`;
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${contentText}\r\n--${boundary}--\r\n`;
  const headers: Record<string, string> = {
    'Content-Type': `multipart/related; boundary=${boundary}`,
  };
  if (etag) headers['If-Match'] = etag;
  const response = await driveFetch(token, `${endpoint}?uploadType=multipart&fields=id`, {
    method,
    headers,
    body,
  });
  const parsed = (await response.json()) as { id: string };
  return parsed.id;
}

async function authenticateWebFirebase(googleAccessToken: string): Promise<WebFirebaseSession | null> {
  if (!firebaseApiKey || !firebaseProjectId) return null;
  try {
    const postBody = new URLSearchParams({
      access_token: googleAccessToken,
      providerId: 'google.com',
    }).toString();
    const resp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=${encodeURIComponent(firebaseApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          postBody,
          requestUri: 'http://localhost',
          returnSecureToken: true,
        }),
      },
    );
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      localId?: string;
      email?: string;
      emailVerified?: boolean;
      idToken?: string;
      refreshToken?: string;
      expiresIn?: string;
    };
    if (!data.localId || !data.email || !data.idToken || !data.refreshToken) return null;
    const secs = Math.max(60, Math.min(3600, Number(data.expiresIn ?? '3600') || 3600) - 60);
    return {
      uid: data.localId,
      email: data.email.toLowerCase(),
      idToken: data.idToken,
      refreshToken: data.refreshToken,
      expiresAt: Date.now() + secs * 1000,
    };
  } catch {
    return null;
  }
}

async function getWebFirebaseCredentials(): Promise<WebFirebaseSession | null> {
  const current = session;
  if (!current || !firebaseApiKey || !firebaseProjectId) return null;
  if (!current.firebase) {
    current.firebase = await authenticateWebFirebase(current.token);
  }
  const fb = current.firebase;
  if (!fb) return null;
  if (Date.now() >= fb.expiresAt) {
    try {
      const resp = await fetch(
        `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(firebaseApiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: fb.refreshToken,
          }),
        },
      );
      if (!resp.ok) return null;
      const refreshed = (await resp.json()) as {
        id_token?: string;
        refresh_token?: string;
        expires_in?: string;
      };
      if (!refreshed.id_token || !refreshed.refresh_token) return null;
      const secs = Math.max(60, Math.min(3600, Number(refreshed.expires_in ?? '3600') || 3600) - 60);
      fb.idToken = refreshed.id_token;
      fb.refreshToken = refreshed.refresh_token;
      fb.expiresAt = Date.now() + secs * 1000;
    } catch {
      return null;
    }
  }
  return fb;
}

function firestoreEndpoint(): string | null {
  if (!firebaseProjectId) return null;
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseProjectId)}/databases/(default)/documents`;
}

export async function webFirebaseNotify(recipient: string, fileId: string): Promise<string | null> {
  const fb = await getWebFirebaseCredentials();
  const base = firestoreEndpoint();
  if (!fb || !base) return null;
  const target = recipient.trim().toLowerCase();
  const link = `https://drive.google.com/file/d/${fileId}/view`;
  const id = await sha256Hex(`${fb.uid}:${target}:${fileId}`);
  const resp = await fetch(`${base}/invitations?documentId=${encodeURIComponent(id)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${fb.idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      fields: {
        senderUid: { stringValue: fb.uid },
        sender: { stringValue: fb.email },
        recipient: { stringValue: target },
        link: { stringValue: link },
      },
    }),
  });
  if (resp.ok || resp.status === 409) return null;
  return `Could not send PostDove notification (HTTP ${resp.status}).`;
}

// ---------------------------------------------------------------------------
// Shared-collection relay (same design as src-tauri/src/firebase.rs).
// The owner also keeps each shared snapshot in Firestore at
// shares/{ownerUid}_{fileId}, readable only by the owner and the invited
// recipient, so recipients never need a Drive file permission or Google Picker.
// ---------------------------------------------------------------------------
type ShareVersion =
  | { kind: 'drive'; etag: string | null }
  | { kind: 'relay'; ownerUid: string; updateTime: string };
type StoreOutcome = 'saved' | 'conflict' | 'denied';

const VALID_FILE_ID = /^[\w-]{8,160}$/;
const VALID_UID = /^[A-Za-z0-9]{1,128}$/;
const NO_DRIVE_ACCESS = 'DRIVE_FILE_ACCESS: Google Drive has not allowed PostDove to read this file.';

function sharePath(ownerUid: string, fileId: string): string | null {
  const base = firestoreEndpoint();
  if (!base || !VALID_UID.test(ownerUid) || !VALID_FILE_ID.test(fileId)) return null;
  return `${base}/shares/${ownerUid}_${fileId}`;
}

async function relayOwner(fileId: string): Promise<string | null> {
  const fb = await getWebFirebaseCredentials();
  const base = firestoreEndpoint();
  if (!fb || !base) return null;
  const link = `https://drive.google.com/file/d/${fileId}/view`;
  try {
    const resp = await fetch(`${base}:runQuery`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fb.idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'invitations' }],
          where: { fieldFilter: { field: { fieldPath: 'recipient' }, op: 'EQUAL', value: { stringValue: fb.email } } },
          limit: 50,
        },
      }),
    });
    if (resp.ok) {
      const rows = (await resp.json()) as Array<{
        document?: { fields?: { link?: { stringValue?: string }; senderUid?: { stringValue?: string } } };
      }>;
      for (const row of Array.isArray(rows) ? rows : []) {
        const fields = row.document?.fields;
        const uid = fields?.senderUid?.stringValue;
        if (fields?.link?.stringValue === link && uid && VALID_UID.test(uid)) return uid;
      }
    }
  } catch {
    // fall through to this account's own share
  }
  return fb.uid;
}

async function relayGet(ownerUid: string, fileId: string) {
  const fb = await getWebFirebaseCredentials();
  const path = sharePath(ownerUid, fileId);
  if (!fb || !path) return null;
  try {
    const resp = await fetch(path, { headers: { Authorization: `Bearer ${fb.idToken}` } });
    if (!resp.ok) return null;
    const doc = (await resp.json()) as {
      updateTime?: string;
      fields?: { snapshot?: { stringValue?: string }; updatedBy?: { stringValue?: string } };
    };
    const text = doc.fields?.snapshot?.stringValue;
    if (typeof text !== 'string') return null;
    return {
      raw: JSON.parse(text) as RawDriveSnapshot,
      updateTime: String(doc.updateTime ?? ''),
      updatedBy: doc.fields?.updatedBy?.stringValue,
    };
  } catch {
    return null;
  }
}

async function relayPut(
  ownerUid: string,
  fileId: string,
  recipient: string | null,
  content: string,
  expected: string | null,
): Promise<StoreOutcome> {
  const fb = await getWebFirebaseCredentials();
  const path = sharePath(ownerUid, fileId);
  if (!fb || !path) return 'denied';
  const fields: Record<string, unknown> = {
    snapshot: { stringValue: content },
    updatedBy: { stringValue: fb.email },
  };
  const params = new URLSearchParams();
  if (recipient) {
    if (fb.uid !== ownerUid) return 'denied';
    fields.ownerUid = { stringValue: fb.uid };
    fields.owner = { stringValue: fb.email };
    fields.recipient = { stringValue: recipient.trim().toLowerCase() };
    fields.fileId = { stringValue: fileId };
  } else {
    params.append('updateMask.fieldPaths', 'snapshot');
    params.append('updateMask.fieldPaths', 'updatedBy');
  }
  if (expected) params.append('currentDocument.updateTime', expected);
  const query = params.toString();
  const resp = await fetch(query ? `${path}?${query}` : path, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${fb.idToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (resp.ok) return 'saved';
  if (resp.status === 403) return 'denied';
  if (resp.status === 409 || resp.status === 404) return 'conflict';
  if (resp.status === 400 && (await resp.text()).includes('FAILED_PRECONDITION')) return 'conflict';
  throw new Error(`The PostDove sharing service rejected the shared collection (HTTP ${resp.status}).`);
}

/** Owner-side, best effort: create or refresh the relay copy. */
async function relayPublish(fileId: string, recipient: string, content: string) {
  const fb = await getWebFirebaseCredentials();
  if (!fb) return;
  try {
    await relayPut(fb.uid, fileId, recipient, content, null);
  } catch {
    // sharing rules not deployed yet: Drive keeps working
  }
}

async function relayDelete(fileId: string) {
  const fb = await getWebFirebaseCredentials();
  const path = fb ? sharePath(fb.uid, fileId) : null;
  if (!fb || !path) return;
  try {
    await fetch(path, { method: 'DELETE', headers: { Authorization: `Bearer ${fb.idToken}` } });
  } catch {
    // best effort
  }
}

async function ownUid(): Promise<string | null> {
  return (await getWebFirebaseCredentials())?.uid ?? null;
}

/** Read a shared snapshot: relay copy first, then the Drive file. */
async function loadShared(token: string | undefined, id: string, ownerUid: string | null) {
  if (ownerUid) {
    const doc = await relayGet(ownerUid, id);
    if (doc) {
      const version: ShareVersion = { kind: 'relay', ownerUid, updateTime: doc.updateTime };
      return { raw: doc.raw, version, lastModifyingEmail: doc.updatedBy };
    }
  }
  if (!token) throw new Error(NO_DRIVE_ACCESS);
  const { raw, etag, lastModifyingEmail } = await readSnapshotWithMeta(token, id);
  const version: ShareVersion = { kind: 'drive', etag };
  return { raw, version, lastModifyingEmail };
}

async function writeDriveSnapshot(token: string, id: string, encoded: string, etag: string | null): Promise<StoreOutcome> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  if (etag) headers['If-Match'] = etag;
  const resp = await fetch(`${UPLOAD}/${encodeURIComponent(id)}?uploadType=media&fields=id`, {
    method: 'PATCH',
    headers,
    body: encoded,
  });
  if (resp.status === 412) return 'conflict';
  if (resp.status === 403) return 'denied';
  if (!resp.ok) throw new Error(`Could not save the shared collection (HTTP ${resp.status}).`);
  return 'saved';
}

/** Write back where it was read from; the owner also refreshes Drive / creates the relay copy. */
async function storeShared(
  token: string | undefined,
  id: string,
  version: ShareVersion,
  encoded: string,
  ownerRecipient: string | null,
  guarded = true,
): Promise<StoreOutcome> {
  if (version.kind === 'relay') {
    const outcome = await relayPut(version.ownerUid, id, ownerRecipient, encoded, guarded ? version.updateTime : null);
    if (outcome === 'saved' && ownerRecipient && token) {
      await writeDriveSnapshot(token, id, encoded, null).catch(() => undefined);
    }
    return outcome;
  }
  if (!token) throw new Error(NO_DRIVE_ACCESS);
  const outcome = await writeDriveSnapshot(token, id, encoded, guarded ? version.etag : null);
  if (outcome === 'saved' && ownerRecipient) await relayPublish(id, ownerRecipient, encoded);
  return outcome;
}

export async function webFirebaseInvitations(): Promise<OnlineInvitation[]> {
  const localSaved = getWebSavedInvitations();
  const fb = await getWebFirebaseCredentials();
  const base = firestoreEndpoint();
  if (!fb || !base) return localSaved;
  try {
    const resp = await fetch(`${base}:runQuery`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fb.idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'invitations' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'recipient' },
              op: 'EQUAL',
              value: { stringValue: fb.email },
            },
          },
          limit: 50,
        },
      }),
    });
    if (!resp.ok) return localSaved;
    const rows = (await resp.json()) as Array<{
      document?: {
        name?: string;
        createTime?: string;
        fields?: {
          sender?: { stringValue?: string };
          link?: { stringValue?: string };
          accepted?: { booleanValue?: boolean };
        };
      };
    }>;
    const remote: OnlineInvitation[] = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const doc = row.document;
      const id = doc?.name?.split('/').pop();
      const sender = doc?.fields?.sender?.stringValue;
      const link = doc?.fields?.link?.stringValue;
      if (!id || !sender || !link) continue;
      remote.push({
        id,
        sender,
        link,
        accepted: Boolean(doc.fields?.accepted?.booleanValue),
      });
    }
    const remoteLinks = new Set(remote.map(item => item.link));
    return [...remote, ...localSaved.filter(item => !remoteLinks.has(item.link))];
  } catch {
    return localSaved;
  }
}

export async function webFirebaseAccept(id: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(id)) return;
  const fb = await getWebFirebaseCredentials();
  const base = firestoreEndpoint();
  if (!fb || !base) throw new Error('Firebase Web session is not active.');
  const resp = await fetch(
    `${base}/invitations/${encodeURIComponent(id)}?updateMask.fieldPaths=accepted&currentDocument.exists=true`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${fb.idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields: { accepted: { booleanValue: true } } }),
    },
  );
  if (!resp.ok) throw new Error(`Could not accept invitation (HTTP ${resp.status}).`);
}

export async function webFirebaseDismiss(id: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(id)) {
    removeWebSavedInvitation(id);
    return;
  }
  const fb = await getWebFirebaseCredentials();
  const base = firestoreEndpoint();
  if (!fb || !base) throw new Error('Firebase Web session is not active.');
  const resp = await fetch(`${base}/invitations/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${fb.idToken}` },
  });
  if (!resp.ok && resp.status !== 404) {
    throw new Error(`Could not dismiss invitation (HTTP ${resp.status}).`);
  }
}

export async function connectWebWorkspace(): Promise<StudioWorkspace> {
  await prepareWebSignIn();
  const token = await authorize();
  const [profile, firebase] = await Promise.all([
    fetchUserProfile(token),
    authenticateWebFirebase(token),
  ]);
  const id = await findPrivateFileId(token, 'workspace-v1');
  const nonce = crypto.randomUUID();
  if (!id) {
    const empty: StudioWorkspace = {
      folders: [],
      requests: [],
      environments: [],
      activeEnvId: '',
      history: [],
    };
    session = { token, nonce, baseline: '', profile, firebase };
    return { ...empty, driveSession: nonce };
  }
  const baseline = await (await driveFetch(token, `${FILES}/${encodeURIComponent(id)}?alt=media`)).text();
  const { format, workspace } = JSON.parse(baseline);
  if (
    format !== 'postdove-workspace-v1'
    || !workspace
    || !['folders', 'requests', 'environments', 'history'].every(key => Array.isArray(workspace[key]))
  ) {
    throw new Error('Unsupported PostDove workspace format.');
  }
  session = { token, id, nonce, baseline, profile, firebase };
  return { ...workspace, driveSession: nonce };
}

export async function reconnectWebDrive(): Promise<GoogleAccountProfile | null> {
  await prepareWebSignIn();
  const token = await authorize();
  const [profile, firebase] = await Promise.all([
    fetchUserProfile(token),
    authenticateWebFirebase(token),
  ]);
  if (session) {
    session.token = token;
    session.profile = profile;
    session.firebase = firebase;
  } else {
    session = { token, nonce: crypto.randomUUID(), baseline: '', profile, firebase };
  }
  return profile;
}

export function disconnectWebWorkspace() {
  session = undefined;
}

export async function saveWebWorkspace(workspace: StudioWorkspace, nonce: string | undefined) {
  const current = session;
  if (!current || (nonce && current.nonce !== nonce)) {
    throw new Error('Sign in to Google Drive before saving.');
  }
  const { token } = current;
  let id = current.id ?? (await findPrivateFileId(token, 'workspace-v1'));
  const body = JSON.stringify({ format: 'postdove-workspace-v1', workspace });
  if (new Blob([body]).size > 24 * 1024 * 1024) {
    throw new Error('The workspace exceeds the 24 MiB limit.');
  }
  if (!id) {
    const folder = await rootFolderId(token, true);
    id = await uploadMultipartJson(
      token,
      'POST',
      UPLOAD,
      {
        name: 'PostDove Workspace.json',
        mimeType: 'application/json',
        parents: folder ? [folder] : ['root'],
        appProperties: { postdovePrivate: 'workspace-v1' },
      },
      body,
    );
    current.id = id;
    current.baseline = body;
    return;
  }
  const file = encodeURIComponent(id);
  const remote = await driveFetch(token, `${FILES}/${file}?alt=media`);
  const remoteText = await remote.text();
  if (current.baseline && remoteText !== current.baseline) {
    throw new Error('The workspace changed in Drive. Reopen it before saving.');
  }
  if (remoteText === body) {
    current.id = id;
    current.baseline = body;
    return;
  }
  const headers = new Headers({ 'Content-Type': 'application/json' });
  const etag = remote.headers.get('ETag');
  if (etag) headers.set('If-Match', etag);
  await driveFetch(token, `${UPLOAD}/${file}?uploadType=media`, {
    method: 'PATCH',
    headers,
    body,
  });
  current.id = id;
  current.baseline = body;
}

// --- Web Online Sharing & Conflict Detection ---

export function webFileId(input: string): string {
  const trimmed = input.trim();
  let extracted = trimmed;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:') {
      throw new Error('Use an HTTPS PostDove invitation or Google Drive link.');
    }
    if (url.origin === 'https://fiansyahm31125.github.io' && url.pathname === '/postdove/share.html') {
      const params = new URLSearchParams(url.hash.replace(/^#/, ''));
      extracted = params.get('file') ?? '';
    } else if (url.origin === 'https://drive.google.com') {
      const segments = url.pathname.split('/').filter(Boolean);
      if (segments.length >= 3 && segments[0] === 'file' && segments[1] === 'd') {
        extracted = segments[2];
      } else if (url.pathname === '/open') {
        extracted = url.searchParams.get('id') ?? '';
      } else {
        extracted = '';
      }
    } else {
      throw new Error('Use a PostDove invitation or a drive.google.com file link.');
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Use ')) throw err;
  }
  if (extracted.length < 8 || extracted.length > 160 || !/^[\w-]+$/.test(extracted)) {
    throw new Error('The link does not contain a valid Google Drive file ID.');
  }
  return extracted;
}

function sanitizeUrl(rawUrl: string): string {
  const base = rawUrl.split(/[?#]/, 1)[0] ?? '';
  const schemeIdx = base.indexOf('://');
  if (schemeIdx === -1) return base;
  const scheme = base.slice(0, schemeIdx);
  const rest = base.slice(schemeIdx + 3);
  const slashIdx = rest.indexOf('/');
  const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const path = slashIdx === -1 ? '' : rest.slice(slashIdx + 1);
  const host = authority.split('@').pop() ?? '';
  return path ? `${scheme}://${host}/${path}` : `${scheme}://${host}`;
}

function pickOnlineConfig(source: Record<string, unknown> | undefined): OnlineRequestConfig {
  if (!source || typeof source !== 'object') return {};
  const safe: OnlineRequestConfig = {};
  for (const field of ['headers', 'params', 'formBody', 'assertions'] as const) {
    const val = source[field];
    if (Array.isArray(val)) safe[field] = val as never;
  }
  if (source.auth && typeof source.auth === 'object') {
    safe.auth = source.auth as OnlineRequestConfig['auth'];
  }
  if (typeof source.bodyMode === 'string') {
    safe.bodyMode = source.bodyMode as OnlineRequestConfig['bodyMode'];
  }
  if (typeof source.bodyContent === 'string') {
    safe.bodyContent = source.bodyContent;
  }
  return safe;
}

type RawDriveSnapshot = {
  format?: string;
  folders?: Array<{ id: string; name: string; desktopParent?: string | null }>;
  requests?: Array<Record<string, unknown>>;
  snapshotUpdatedBy?: string;
  snapshotUpdatedAction?: string;
  snapshotUpdatedAt?: number;
  snapshotUpdatedClientId?: string;
};

function decodeWebSnapshot(raw: RawDriveSnapshot): SharedSnapshot {
  if (raw?.format !== 'postdove-drive-v1' || !Array.isArray(raw.folders) || !raw.folders.length || !Array.isArray(raw.requests)) {
    throw new Error('The file is not a supported PostDove snapshot.');
  }
  const folderIds = new Set(raw.folders.map(f => f.id));
  const folders = raw.folders.map(folder => ({
    id: folder.id,
    name: folder.name,
    desktopParent: folder.desktopParent && folderIds.has(folder.desktopParent) ? folder.desktopParent : null,
  }));
  const requests: SharedSnapshot['requests'] = raw.requests
    .filter(req => typeof req.id === 'string' && typeof req.folderId === 'string' && folderIds.has(req.folderId as string))
    .map(req => {
      const headers = Array.isArray(req.headers)
        ? req.headers.filter((h): h is string => typeof h === 'string')
        : [];
      const parameters = Array.isArray(req.parameters)
        ? req.parameters.filter((p): p is string => typeof p === 'string')
        : [];
      const config = pickOnlineConfig(req.onlineConfig as Record<string, unknown> | undefined);
      const lastEdit: OnlineLastEdit | undefined =
        req.onlineEditBy || req.onlineEditAction || req.onlineEditAt || req.onlineEditClientId
          ? {
              email: typeof req.onlineEditBy === 'string' ? req.onlineEditBy : undefined,
              action: typeof req.onlineEditAction === 'string' ? req.onlineEditAction : undefined,
              updatedAt: typeof req.onlineEditAt === 'number' ? req.onlineEditAt : undefined,
              clientId: typeof req.onlineEditClientId === 'string' ? req.onlineEditClientId : undefined,
            }
          : undefined;
      return {
        id: req.id as string,
        folderId: req.folderId as string,
        name: String(req.name ?? 'Untitled'),
        method: String(req.method ?? 'GET'),
        url: sanitizeUrl(String(req.url ?? '')),
        headers,
        parameters,
        ...(Object.keys(config).length ? { onlineConfig: config } : {}),
        ...(lastEdit ? { lastEdit } : {}),
      };
    });
  return {
    folders,
    requests,
    ...(typeof raw.snapshotUpdatedBy === 'string' ? { snapshotUpdatedBy: raw.snapshotUpdatedBy } : {}),
    ...(typeof raw.snapshotUpdatedAction === 'string' ? { snapshotUpdatedAction: raw.snapshotUpdatedAction } : {}),
    ...(typeof raw.snapshotUpdatedAt === 'number' ? { snapshotUpdatedAt: raw.snapshotUpdatedAt } : {}),
    ...(typeof raw.snapshotUpdatedClientId === 'string' ? { snapshotUpdatedClientId: raw.snapshotUpdatedClientId } : {}),
  };
}

async function readSnapshotWithMeta(token: string, id: string) {
  const mediaResp = await fetch(`${FILES}/${encodeURIComponent(id)}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (mediaResp.status === 403 || mediaResp.status === 404) {
    throw new Error('DRIVE_FILE_ACCESS: Google Drive has not allowed PostDove to read this file.');
  }
  if (!mediaResp.ok) throw new Error(`Could not read Drive snapshot (HTTP ${mediaResp.status}).`);
  const etag = mediaResp.headers.get('ETag');
  const raw = (await mediaResp.json()) as RawDriveSnapshot;
  let lastModifyingEmail: string | undefined;
  try {
    const metaResp = await fetch(
      `${FILES}/${encodeURIComponent(id)}?fields=lastModifyingUser(emailAddress,displayName)`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (metaResp.ok) {
      const meta = (await metaResp.json()) as { lastModifyingUser?: { emailAddress?: string; displayName?: string } };
      lastModifyingEmail = meta.lastModifyingUser?.emailAddress ?? meta.lastModifyingUser?.displayName;
    }
  } catch {
    // ignore optional metadata error
  }
  return { raw, etag, lastModifyingEmail };
}

function extractRemoteActor(
  req: Record<string, unknown> | undefined,
  raw: RawDriveSnapshot,
  lastModifyingEmail?: string,
  fallbackEmail?: string,
) {
  const email =
    (typeof req?.onlineEditBy === 'string' && req.onlineEditBy.trim()) ||
    (typeof raw.snapshotUpdatedBy === 'string' && raw.snapshotUpdatedBy.trim()) ||
    lastModifyingEmail?.trim() ||
    fallbackEmail?.trim() ||
    'Another collaborator';
  const fields = Array.isArray(req?.onlineEditFields) ? req.onlineEditFields.join(', ') : '';
  const action =
    (typeof req?.onlineEditAction === 'string' && req.onlineEditAction.trim()) ||
    (typeof raw.snapshotUpdatedAction === 'string' && raw.snapshotUpdatedAction.trim()) ||
    (req
      ? `Edited ${String(req.method ?? 'GET')} "${String(req.name ?? 'Request')}"${fields ? ` (${fields})` : ''}`
      : 'Updated shared collection on Google Drive');
  const updatedAt =
    (typeof req?.onlineEditAt === 'number' ? req.onlineEditAt : undefined) ??
    (typeof raw.snapshotUpdatedAt === 'number' ? raw.snapshotUpdatedAt : undefined);
  const clientId =
    (typeof req?.onlineEditClientId === 'string' ? req.onlineEditClientId : undefined) ??
    (typeof raw.snapshotUpdatedClientId === 'string' ? raw.snapshotUpdatedClientId : undefined);
  return { email, action, updatedAt, clientId };
}

function makeConflictError(payload: {
  email: string;
  action: string;
  updatedAt?: number;
  requestId?: string;
  requestName?: string;
  canOverwrite: boolean;
  clientId?: string;
  latestSnapshot?: SharedSnapshot;
}) {
  return new Error(`ONLINE_CONFLICT:${JSON.stringify(payload)}`);
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function webReadSharedSnapshot(link: string): Promise<SharedSnapshot> {
  if (!session) throw new Error('Connect your Google Drive account first.');
  const id = webFileId(link);
  const { raw } = await loadShared(session.token, id, await relayOwner(id));
  return decodeWebSnapshot(raw);
}

export async function webSaveSharedRequest(args: {
  link: string;
  requestId: string;
  expected: SharedSnapshot['requests'][number];
  draft: {
    name: string;
    method: string;
    url: string;
    onlineConfig: OnlineRequestConfig;
    headers: Array<{ key: string; enabled: boolean }>;
    params: Array<{ key: string; enabled: boolean }>;
  };
  clientId: string;
  actionSummary: string;
  force: boolean;
}): Promise<SharedSnapshot> {
  if (!session) throw new Error('Connect your Google Drive account first.');
  const token = session.token;
  const actorEmail = session.profile?.email ?? 'Unknown user';
  const id = webFileId(args.link);
  const owner = await relayOwner(id);

  for (let attempt = 0; attempt < 2; attempt++) {
    const { raw, version, lastModifyingEmail } = await loadShared(token, id, owner);
    const snap = decodeWebSnapshot(raw);
    const rawList = raw.requests ?? [];
    const pos = rawList.findIndex(r => r.id === args.requestId);
    if (pos === -1) {
      const actor = extractRemoteActor(undefined, raw, lastModifyingEmail);
      throw makeConflictError({
        ...actor,
        requestId: args.requestId,
        requestName: args.draft.name,
        canOverwrite: false,
        latestSnapshot: snap,
      });
    }
    const reqObj = rawList[pos];
    if (!args.force) {
      const sanitizedDraftCheck = decodeWebSnapshot({
        format: 'postdove-drive-v1',
        folders: [{ id: 'f', name: 'f' }],
        requests: [
          {
            ...reqObj,
            folderId: 'f',
          },
        ],
      }).requests[0];
      const fieldDiff =
        sanitizedDraftCheck.name !== args.expected.name ||
        sanitizedDraftCheck.method !== args.expected.method ||
        sanitizedDraftCheck.url !== args.expected.url ||
        JSON.stringify(sanitizedDraftCheck.headers) !== JSON.stringify(args.expected.headers) ||
        JSON.stringify(sanitizedDraftCheck.parameters) !== JSON.stringify(args.expected.parameters);
      const configDiff =
        JSON.stringify(pickOnlineConfig(reqObj.onlineConfig as Record<string, unknown>)) !==
        JSON.stringify(pickOnlineConfig(args.expected.onlineConfig as Record<string, unknown>));
      const actor = extractRemoteActor(reqObj, raw, lastModifyingEmail);
      const expectedAt = args.expected.lastEdit?.updatedAt ?? 0;
      const newerByOther =
        typeof actor.updatedAt === 'number' &&
        actor.updatedAt > expectedAt &&
        (actor.clientId !== args.clientId || actor.email.toLowerCase() !== actorEmail.toLowerCase());
      if (fieldDiff || configDiff || newerByOther) {
        throw makeConflictError({
          ...actor,
          requestId: args.requestId,
          requestName: String(reqObj.name ?? args.draft.name),
          canOverwrite: true,
          latestSnapshot: snap,
        });
      }
    }

    const nextHeaders = args.draft.headers.filter(h => h.enabled).map(h => h.key);
    const nextParams = args.draft.params.filter(p => p.enabled).map(p => p.key);
    const nextUrl = sanitizeUrl(args.draft.url);
    const prevConfig = pickOnlineConfig(reqObj.onlineConfig as Record<string, unknown>);
    const mergedConfig = { ...prevConfig, ...args.draft.onlineConfig };
    const prevStamp = typeof reqObj.onlineEditAt === 'number' ? reqObj.onlineEditAt : 0;
    const nextStamp = Math.max(Date.now(), prevStamp + 1);

    rawList[pos] = {
      ...reqObj,
      name: args.draft.name,
      method: args.draft.method,
      url: nextUrl,
      headers: nextHeaders,
      parameters: nextParams,
      ...(Object.keys(mergedConfig).length ? { onlineConfig: mergedConfig } : {}),
      editedOnline: true,
      onlineEditFields: [...EDITABLE_FIELDS],
      onlineEditAt: nextStamp,
      onlineEditBy: actorEmail,
      onlineEditAction: args.actionSummary,
      onlineEditClientId: args.clientId,
    };
    raw.snapshotUpdatedBy = actorEmail;
    raw.snapshotUpdatedAction = args.actionSummary;
    raw.snapshotUpdatedAt = nextStamp;
    raw.snapshotUpdatedClientId = args.clientId;

    const encoded = JSON.stringify(raw);
    if (new Blob([encoded]).size > MAX_SNAPSHOT_BYTES) {
      throw new Error('The online snapshot exceeds the size limit.');
    }
    const outcome = await storeShared(token, id, version, encoded, null);
    if (outcome === 'conflict') {
      if (args.force && attempt === 0) continue;
      const latest = await loadShared(token, id, owner);
      const latestReq = latest.raw.requests?.find(r => r.id === args.requestId);
      const actor = extractRemoteActor(latestReq, latest.raw, latest.lastModifyingEmail);
      throw makeConflictError({
        ...actor,
        requestId: args.requestId,
        requestName: String(latestReq?.name ?? args.draft.name),
        canOverwrite: Boolean(latestReq),
        latestSnapshot: decodeWebSnapshot(latest.raw),
      });
    }
    if (outcome === 'denied') {
      throw new Error('Editing was denied. Ask the owner for Editor access.');
    }
    return decodeWebSnapshot(raw);
  }
  throw new Error('Could not save the online request.');
}

async function loadWebPairingsFile(): Promise<{ fileId: string | null; etag: string | null; pairings: OnlinePairing[] }> {
  const token = session?.token;
  if (!token) throw new Error('Connect your Google Drive account first.');
  const id = await findPrivateFileId(token, 'pairings-v1');
  if (!id) return { fileId: null, etag: null, pairings: [] };
  const resp = await driveFetch(token, `${FILES}/${encodeURIComponent(id)}?alt=media`);
  const etag = resp.headers.get('ETag');
  const pairings = (await resp.json()) as OnlinePairing[];
  return { fileId: id, etag, pairings: Array.isArray(pairings) ? pairings : [] };
}

export async function webDrivePairings(): Promise<OnlinePairing[]> {
  if (!session?.token) return [];
  const { pairings } = await loadWebPairingsFile();
  return pairings;
}

export async function webShareEnabled(args: {
  email: string;
  workspace: { folders: CollectionFolder[]; requests: ApiRequest[] };
  force?: boolean;
  clientId?: string;
  actionSummary?: string;
  knownEditAt?: Record<string, number>;
}): Promise<string | null> {
  const current = session;
  const token = current?.token;
  if (!token || !current) throw new Error('Connect your Google Drive account first.');
  const actorEmail = current.profile?.email ?? 'Unknown user';
  const targetEmail = args.email.trim().toLowerCase();
  if (!targetEmail || targetEmail === actorEmail.toLowerCase()) {
    throw new Error('Enter another Google account’s email address.');
  }
  const { fileId: pairingsFileId, etag: pairingsEtag, pairings } = await loadWebPairingsFile();
  const previous = pairings.find(p => p.email.toLowerCase() === targetEmail);
  const enabledFolders = args.workspace.folders.map(f => ({
    id: String(f.id),
    name: String(f.name),
    desktopParent: typeof f.desktopParent === 'string' ? f.desktopParent : null,
  }));
  const enabledIds = enabledFolders.map(f => f.id);
  if (!enabledIds.length) throw new Error('Turn on at least one collection before sharing.');
  if (previous && previous.folderIds.some(fid => !enabledIds.includes(fid))) {
    throw new Error('Restore the previously shared collections before updating this pairing, or disconnect it.');
  }

  const nextRequests: Array<Record<string, unknown>> = args.workspace.requests.map(req => ({
    id: String(req.id),
    folderId: String(req.folderId),
    name: String(req.name ?? 'Untitled'),
    method: String(req.method ?? 'GET'),
    url: sanitizeUrl(String(req.url ?? '')),
    headers: Array.isArray(req.headers)
      ? req.headers.filter(h => h.enabled).map(h => String(h.key ?? ''))
      : [],
    parameters: Array.isArray(req.params)
      ? req.params.filter(p => p.enabled).map(p => String(p.key ?? ''))
      : [],
    onlineConfig: pickOnlineConfig(req as unknown as Record<string, unknown>),
  }));

  const timestamp = Date.now();
  const actionSummary =
    args.actionSummary?.trim() ||
    `Updated shared collections (${enabledFolders.slice(0, 3).map(f => f.name).join(', ')})`;

  if (previous?.fileId) {
    const { raw: prior, lastModifyingEmail } = await loadShared(token, previous.fileId, await ownUid());
    if (!args.force) {
      for (const priorReq of prior.requests ?? []) {
        if (priorReq.editedOnline !== true || typeof priorReq.id !== 'string') continue;
        const actor = extractRemoteActor(priorReq, prior, lastModifyingEmail, targetEmail);
        const sameClient = Boolean(args.clientId && actor.clientId === args.clientId);
        if (sameClient && actor.email.toLowerCase() === actorEmail.toLowerCase()) continue;
        const nextReq = nextRequests.find(r => r.id === priorReq.id);
        const knownAt = args.knownEditAt?.[priorReq.id] ?? 0;
        const remoteAt = actor.updatedAt ?? 1;
        const differs =
          !nextReq ||
          EDITABLE_FIELDS.some(f => JSON.stringify(priorReq[f]) !== JSON.stringify(nextReq[f])) ||
          JSON.stringify(pickOnlineConfig(priorReq.onlineConfig as Record<string, unknown>)) !==
            JSON.stringify(pickOnlineConfig(nextReq.onlineConfig as Record<string, unknown>));
        if (differs && (remoteAt > knownAt || !(priorReq.id in (args.knownEditAt ?? {})))) {
          throw makeConflictError({
            ...actor,
            requestId: priorReq.id,
            requestName: String(priorReq.name ?? ''),
            canOverwrite: true,
          });
        }
      }
    } else {
      for (const req of nextRequests) {
        req.editedOnline = true;
        req.onlineEditFields = [...EDITABLE_FIELDS];
        req.onlineEditBy = actorEmail;
        req.onlineEditAction = actionSummary;
        req.onlineEditAt = timestamp;
        if (args.clientId) req.onlineEditClientId = args.clientId;
      }
    }
  }

  const snapshotPayload: RawDriveSnapshot = {
    format: 'postdove-drive-v1',
    folders: enabledFolders,
    requests: nextRequests,
    snapshotUpdatedBy: actorEmail,
    snapshotUpdatedAction: actionSummary,
    snapshotUpdatedAt: timestamp,
    ...(args.clientId ? { snapshotUpdatedClientId: args.clientId } : {}),
  };
  const encodedSnap = JSON.stringify(snapshotPayload);
  if (new Blob([encodedSnap]).size > MAX_SNAPSHOT_BYTES) {
    throw new Error('This folder snapshot exceeds the size limit.');
  }
  const key = await sha256Hex(targetEmail);
  const metadata: Record<string, unknown> = {
    name: 'Shared collections.json',
    mimeType: 'application/json',
    writersCanShare: false,
    appProperties: { postdovePairing: key },
  };
  let sharedFileId: string;
  if (previous?.fileId) {
    sharedFileId = await uploadMultipartJson(
      token,
      'PATCH',
      `${UPLOAD}/${encodeURIComponent(previous.fileId)}`,
      metadata,
      encodedSnap,
    );
  } else {
    const folder = await rootFolderId(token, true);
    metadata.parents = folder ? [folder] : ['root'];
    sharedFileId = await uploadMultipartJson(token, 'POST', UPLOAD, metadata, encodedSnap);
    const permBody = JSON.stringify({ type: 'user', role: 'writer', emailAddress: targetEmail });
    const permResp = await fetch(
      `${FILES}/${encodeURIComponent(sharedFileId)}/permissions?fields=id&sendNotificationEmail=false`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: permBody,
      },
    );
    if (permResp.status === 400) {
      await driveFetch(
        token,
        `${FILES}/${encodeURIComponent(sharedFileId)}/permissions?fields=id&sendNotificationEmail=true`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: permBody,
        },
      );
    } else if (!permResp.ok) {
      let detail = '';
      try {
        const errJson = (await permResp.json()) as { error?: { message?: string } };
        if (errJson?.error?.message) detail = `: ${errJson.error.message}`;
      } catch {
        // ignore
      }
      throw new Error(`Google Drive returned HTTP ${permResp.status}${detail}`);
    }
  }

  await relayPublish(sharedFileId, targetEmail, encodedSnap);

  const nextPairings = [
    ...pairings.filter(p => p.email.toLowerCase() !== targetEmail),
    { email: targetEmail, folderIds: enabledIds, fileId: sharedFileId },
  ].sort((a, b) => a.email.localeCompare(b.email));
  const encodedPairings = JSON.stringify(nextPairings);
  if (pairingsFileId) {
    await uploadMultipartJson(
      token,
      'PATCH',
      `${UPLOAD}/${encodeURIComponent(pairingsFileId)}`,
      { name: 'PostDove Online Pairings.json', mimeType: 'application/json', appProperties: { postdovePrivate: 'pairings-v1' } },
      encodedPairings,
      pairingsEtag,
    );
  } else {
    const folder = await rootFolderId(token, true);
    await uploadMultipartJson(
      token,
      'POST',
      UPLOAD,
      {
        name: 'PostDove Online Pairings.json',
        mimeType: 'application/json',
        parents: folder ? [folder] : ['root'],
        appProperties: { postdovePrivate: 'pairings-v1' },
      },
      encodedPairings,
    );
  }
  return webFirebaseNotify(targetEmail, sharedFileId);
}

export async function webDisconnectPairing(email: string): Promise<void> {
  const token = session?.token;
  if (!token) throw new Error('Connect your Google Drive account first.');
  const { fileId: pairingsFileId, etag: pairingsEtag, pairings } = await loadWebPairingsFile();
  const target = pairings.find(p => p.email.toLowerCase() === email.trim().toLowerCase());
  if (!target) throw new Error('This online pairing is no longer active.');
  if (target.fileId) await relayDelete(target.fileId);
  const nextPairings = pairings.filter(p => p.email.toLowerCase() !== target.email.toLowerCase());
  if (pairingsFileId) {
    await uploadMultipartJson(
      token,
      'PATCH',
      `${UPLOAD}/${encodeURIComponent(pairingsFileId)}`,
      { name: 'PostDove Online Pairings.json', mimeType: 'application/json', appProperties: { postdovePrivate: 'pairings-v1' } },
      JSON.stringify(nextPairings),
      pairingsEtag,
    );
  }
}

export async function webOutgoingEdits() {
  const token = session?.token;
  if (!token) return [];
  const pairings = await webDrivePairings();
  const uid = await ownUid();
  const edits: Array<Record<string, unknown>> = [];
  for (const pairing of pairings) {
    if (!pairing.fileId) continue;
    try {
      const { raw, version, lastModifyingEmail } = await loadShared(token, pairing.fileId, uid);
      if (version.kind === 'drive') {
        // Share made before the relay existed: give the recipient a relay copy.
        await relayPublish(pairing.fileId, pairing.email, JSON.stringify(raw));
      }
      const snap = decodeWebSnapshot(raw);
      for (const reqRaw of raw.requests ?? []) {
        if (reqRaw.editedOnline !== true || typeof reqRaw.id !== 'string') continue;
        const pub = snap.requests.find(r => r.id === reqRaw.id);
        if (!pub || !pairing.folderIds.includes(pub.folderId)) continue;
        const fields = EDITABLE_FIELDS.filter(
          f => !Array.isArray(reqRaw.onlineEditFields) || reqRaw.onlineEditFields.includes(f),
        );
        const actor = extractRemoteActor(reqRaw, raw, lastModifyingEmail, pairing.email);
        const stamp = actor.updatedAt ?? 0;
        const revHash = await sha256Hex(JSON.stringify([pairing.fileId, pub, fields]));
        const revision = `${String(stamp).padStart(20, '0')}-${revHash}`;
        edits.push({
          request: pub,
          fields,
          revision,
          email: actor.email,
          action: actor.action,
          updatedAt: actor.updatedAt,
          clientId: actor.clientId,
          fileId: pairing.fileId,
          pairingEmail: pairing.email,
        });
      }
    } catch {
      // ignore temporary errors
    }
  }
  return edits;
}

export async function webPushLocalRequest(args: {
  request: Record<string, unknown>;
  expectedRevision: string | null;
  actionSummary: string;
  clientId: string;
  force: boolean;
}) {
  const current = session;
  const token = current?.token;
  if (!token || !current) throw new Error('Connect your Google Drive account first.');
  const actorEmail = current.profile?.email ?? 'Unknown user';
  const requestId = String(args.request.id ?? '');
  const folderId = String(args.request.folderId ?? '');
  const pairings = (await webDrivePairings()).filter(p => p.folderIds.includes(folderId));
  if (!pairings.length) return { pushed: 0 };

  let pushed = 0;
  let latestRevision: string | null = null;
  const uid = await ownUid();
  for (const pairing of pairings) {
    if (!pairing.fileId) continue;
    const { raw, version, lastModifyingEmail } = await loadShared(token, pairing.fileId, uid);
    const list = raw.requests ?? [];
    const pos = list.findIndex(r => r.id === requestId);
    if (pos === -1) continue;
    const remoteReq = list[pos];
    if (!args.force && remoteReq.editedOnline === true) {
      const snap = decodeWebSnapshot(raw);
      const pub = snap.requests.find(r => r.id === requestId);
      const fields = EDITABLE_FIELDS.filter(
        f => !Array.isArray(remoteReq.onlineEditFields) || remoteReq.onlineEditFields.includes(f),
      );
      const stamp = typeof remoteReq.onlineEditAt === 'number' ? remoteReq.onlineEditAt : 0;
      const rev = pub
        ? `${String(stamp).padStart(20, '0')}-${await sha256Hex(JSON.stringify([pairing.fileId, pub, fields]))}`
        : null;
      const actor = extractRemoteActor(remoteReq, raw, lastModifyingEmail, pairing.email);
      const isOther =
        actor.clientId !== args.clientId || actor.email.toLowerCase() !== actorEmail.toLowerCase();
      if (isOther && rev !== args.expectedRevision) {
        throw makeConflictError({
          ...actor,
          requestId,
          requestName: String(remoteReq.name ?? ''),
          canOverwrite: true,
        });
      }
    }
    const prevStamp = typeof remoteReq.onlineEditAt === 'number' ? remoteReq.onlineEditAt : 0;
    const nextStamp = Math.max(Date.now(), prevStamp + 1);
    list[pos] = {
      ...remoteReq,
      name: String(args.request.name ?? ''),
      method: String(args.request.method ?? 'GET'),
      url: sanitizeUrl(String(args.request.url ?? '')),
      headers: Array.isArray(args.request.headers)
        ? (args.request.headers as Array<{ key?: string; enabled?: boolean }>).filter(h => h.enabled).map(h => String(h.key ?? ''))
        : [],
      parameters: Array.isArray(args.request.params)
        ? (args.request.params as Array<{ key?: string; enabled?: boolean }>).filter(p => p.enabled).map(p => String(p.key ?? ''))
        : [],
      onlineConfig: pickOnlineConfig(args.request),
      editedOnline: true,
      onlineEditFields: [...EDITABLE_FIELDS],
      onlineEditAt: nextStamp,
      onlineEditBy: actorEmail,
      onlineEditAction: args.actionSummary,
      onlineEditClientId: args.clientId,
    };
    raw.snapshotUpdatedBy = actorEmail;
    raw.snapshotUpdatedAction = args.actionSummary;
    raw.snapshotUpdatedAt = nextStamp;
    raw.snapshotUpdatedClientId = args.clientId;

    const encoded = JSON.stringify(raw);
    const outcome = await storeShared(token, pairing.fileId, version, encoded, pairing.email, !args.force);
    if (outcome !== 'saved') {
      throw new Error(outcome === 'conflict'
        ? 'The shared collection changed while syncing. Try again.'
        : 'Could not sync the shared collection.');
    }
    const pub = decodeWebSnapshot(raw).requests.find(r => r.id === requestId);
    if (pub) {
      latestRevision = `${String(nextStamp).padStart(20, '0')}-${await sha256Hex(JSON.stringify([pairing.fileId, pub, EDITABLE_FIELDS]))}`;
    }
    pushed++;
  }
  return { pushed, revision: latestRevision };
}

function webInvitationsKey() {
  const email = session?.profile?.email?.toLowerCase() || 'default';
  return `postdove.web.sharedLinks.v1:${email}`;
}

export function getWebSavedInvitations(): OnlineInvitation[] {
  try {
    const raw = localStorage.getItem(webInvitationsKey());
    if (!raw) return [];
    const parsed = JSON.parse(raw) as OnlineInvitation[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function addWebSavedInvitation(link: string, sender = 'Google Drive Link'): OnlineInvitation[] {
  const id = `web_${webFileId(link)}`;
  const normalizedLink = `https://drive.google.com/file/d/${webFileId(link)}/view`;
  const list = getWebSavedInvitations().filter(item => item.id !== id);
  const next: OnlineInvitation[] = [{ id, sender, link: normalizedLink, accepted: true }, ...list];
  try {
    localStorage.setItem(webInvitationsKey(), JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

export function removeWebSavedInvitation(id: string): OnlineInvitation[] {
  const next = getWebSavedInvitations().filter(item => item.id !== id);
  try {
    localStorage.setItem(webInvitationsKey(), JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}
