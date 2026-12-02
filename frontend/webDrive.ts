import type { StudioWorkspace } from './main';

const scope = 'https://www.googleapis.com/auth/drive.file';
const files = 'https://www.googleapis.com/drive/v3/files';
const clientId = import.meta.env.VITE_POSTDOVE_GOOGLE_WEB_CLIENT_ID?.trim();
const owned = "trashed = false and 'me' in owners";

type TokenResponse = { access_token?: string; scope?: string; error?: string };
type TokenClient = { requestAccessToken(options: { prompt: string }): void };
type OAuth = {
  initTokenClient(options: {
    client_id: string; scope: string; include_granted_scopes: boolean;
    callback(response: TokenResponse): void; error_callback(): void;
  }): TokenClient;
};
let oauth: OAuth | undefined;
let session: { token: string; id: string; nonce: string; baseline: string } | undefined;

export const webSignInConfigured = Boolean(clientId);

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

function authorize(): Promise<string> {
  if (!oauth || !clientId) return Promise.reject(new Error('Google Web OAuth is not ready.'));
  const identity = oauth;
  return new Promise((resolve, reject) => {
    identity.initTokenClient({
      client_id: clientId, scope, include_granted_scopes: false,
      callback: response => {
        if (response.access_token && response.scope?.split(' ').includes(scope)) resolve(response.access_token);
        else reject(new Error(response.error ?? 'Google Drive access was not granted.'));
      },
      error_callback: () => reject(new Error('Google sign-in was closed or blocked.')),
    }).requestAccessToken({ prompt: 'select_account' });
  });
}

async function driveFetch(token: string, url: string, options?: RequestInit) {
  const headers = new Headers(options?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(url, { ...options, headers, redirect: 'error' });
  if (response.status === 401) throw new Error('Google Drive session expired. Sign in again.');
  if (response.status === 412) throw new Error('The workspace changed in Drive. Reopen it before saving.');
  if (!response.ok) throw new Error(`Google Drive returned HTTP ${response.status}.`);
  return response;
}

async function workspaceId(token: string) {
  const folders = new URLSearchParams({
    q: `${owned} and 'root' in parents and mimeType = 'application/vnd.google-apps.folder' and appProperties has { key='postdove' and value='root-v1' }`,
    fields: 'nextPageToken,files(id,shared)', pageSize: '2',
  });
  const roots = await (await driveFetch(token, `${files}?${folders}`)).json();
  if (roots.nextPageToken || roots.files.length > 1) throw new Error('Multiple PostDove folders were found in Google Drive.');
  const folder = roots.files[0];
  if (folder && (folder.shared !== false || !/^[\w-]+$/.test(folder.id))) throw new Error('The PostDove folder must be private.');
  const parents = folder ? `('${folder.id}' in parents or 'root' in parents)` : "'root' in parents";
  const q = `${owned} and ${parents} and appProperties has { key='postdovePrivate' and value='workspace-v1' }`;
  const query = new URLSearchParams({ q, fields: 'nextPageToken,files(id,shared,ownedByMe)', pageSize: '2' });
  const data = await (await driveFetch(token, `${files}?${query}`)).json();
  if (data.nextPageToken || data.files.length > 1) throw new Error('Multiple PostDove workspace files were found. Resolve the duplicates in Google Drive.');
  const file = data.files[0];
  if (!file) throw new Error('No accessible PostDove workspace was found. Open your workspace in PostDove Desktop first and use the same Google account.');
  if (!file.ownedByMe || file.shared !== false) throw new Error('The PostDove workspace must be private.');
  return file.id as string;
}

export async function connectWebWorkspace(): Promise<StudioWorkspace> {
  const token = await authorize();
  const id = await workspaceId(token);
  const baseline = await (await driveFetch(token, `${files}/${encodeURIComponent(id)}?alt=media`)).text();
  const { format, workspace } = JSON.parse(baseline);
  if (format !== 'postdove-workspace-v1' || !workspace ||
      !['folders', 'requests', 'environments', 'history'].every(key => Array.isArray(workspace[key]))) {
    throw new Error('Unsupported PostDove workspace format.');
  }
  const nonce = crypto.randomUUID();
  session = { token, id, nonce, baseline };
  return { ...workspace, driveSession: nonce };
}

export function disconnectWebWorkspace() {
  session = undefined;
}

export async function saveWebWorkspace(workspace: StudioWorkspace, nonce: string | undefined) {
  const current = session;
  if (!current || current.nonce !== nonce) throw new Error('Sign in to Google Drive before saving.');
  const { token, id } = current;
  if (await workspaceId(token) !== id) throw new Error('The workspace file changed. Reopen it before saving.');
  const file = encodeURIComponent(id);
  const remote = await driveFetch(token, `${files}/${file}?alt=media`);
  if (await remote.text() !== current.baseline) throw new Error('The workspace changed in Drive. Reopen it before saving.');
  if (session !== current) throw new Error('The active workspace session changed.');
  const body = JSON.stringify({ format: 'postdove-workspace-v1', workspace });
  if (new Blob([body]).size > 24 * 1024 * 1024) throw new Error('The workspace exceeds the 24 MiB limit.');
  const headers = new Headers({ 'Content-Type': 'application/json' });
  const etag = remote.headers.get('ETag');
  if (etag) headers.set('If-Match', etag);
  await driveFetch(token, `https://www.googleapis.com/upload/drive/v3/files/${file}?uploadType=media`, {
    method: 'PATCH', headers, body,
  });
  current.baseline = body;
}
