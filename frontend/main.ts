import { invoke, isTauri } from '@tauri-apps/api/core';
import { connectWebWorkspace, saveWebWorkspace } from './webDrive';
import { executeViaWebMirror, isWebMirrorActive, pushWebMirrorWorkspace } from './utils/webMirror';
import type { ApiEnvironment, ApiRequest, ApiResponse, CollectionFolder, CollectionVariableProfiles, EnvironmentVariable, HistoryEntry, KeyValueItem, MultipartFormItem, StoredCookie, TestCase, TestRun, TestScenario } from './types/api';
import { INITIAL_ENVIRONMENTS, INITIAL_FOLDERS, INITIAL_REQUESTS } from './data/seedData';
import { parseParamsFromUrl, uid } from './utils/httpUtils';
import { DEFAULT_POST_REQUEST_SCRIPT, DEFAULT_PRE_REQUEST_SCRIPT } from './utils/requestScript';
import { folderAncestors } from './utils/folderTree';
import type { Appearance } from './themes';

const DEFAULT_AUTH = {
  type: 'none', bearerToken: '', apiKeyName: '', apiKeyValue: '',
  apiKeyIn: 'header', basicUsername: '', basicPassword: '',
} as const;

export interface StudioWorkspace {
  folders: CollectionFolder[];
  requests: ApiRequest[];
  environments: ApiEnvironment[];
  activeEnvId: string;
  history: HistoryEntry[];
  responsesById?: Record<string, ApiResponse>;
  testScenarios?: TestScenario[];
  testCases?: TestCase[];
  testRuns?: TestRun[];
  cookies?: StoredCookie[];
  autoCookies?: boolean;
  theme?: string;
  appearance?: Appearance;
  driveSession?: string;
}

interface LegacyCollection {
  name: string; version?: string; docs?: string; folders: string[];
  environments?: Record<string, string>; headers?: string; variables?: string;
  expected_status?: string; postman_collection?: unknown;
}
interface LegacyRequest {
  collection: number; name: string; folder: string; method: string; url: string;
  headers: string; body: string; bearer: string; postman_item?: unknown;
}
interface LegacyWorkspace { collections: LegacyCollection[]; requests: LegacyRequest[] }
interface Imported { collection: LegacyCollection; requests: LegacyRequest[] }

interface WireReply {
  status: number; statusText: string; headers: Record<string, string>; cookies: string[];
  body: string; sizeBytes: number; durationMs: number; finalUrl: string;
}

export interface PickedFile {
  path: string;
  name: string;
  contentType: string;
}

export async function pickDesktopFile() {
  return invoke<PickedFile | null>('pick_file');
}

export interface DesktopMultipartField {
  key: string;
  fieldType: 'text' | 'file';
  value: string;
  contentType: string;
}

export async function executeDesktop(
  request: {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: string;
    multipart?: DesktopMultipartField[];
    binaryFile?: string;
  },
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  try {
    let data: WireReply;
    if (isTauri()) {
      data = await invoke<WireReply>('execute_studio', { request });
    } else if (isWebMirrorActive()) {
      data = await executeViaWebMirror<WireReply>(request, signal);
    } else {
      const url = new URL(request.url);
      if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Enter an HTTP or HTTPS URL.');
      if (request.binaryFile || request.multipart?.some(field => field.fieldType === 'file')) {
        throw new Error('Use PostDove Desktop for request bodies that reference local files.');
      }
      const headers = new Headers(request.headers);
      let body: BodyInit | undefined = request.body || undefined;
      if (request.multipart) {
        const form = new FormData();
        for (const field of request.multipart) form.append(field.key, field.value);
        headers.delete('Content-Type');
        body = form;
      }
      const start = performance.now();
      const response = await fetch(url, {
        method: request.method, headers, signal, credentials: 'omit',
        body: /^(GET|HEAD)$/i.test(request.method) ? undefined : body,
      }).catch(error => {
        signal?.throwIfAborted();
        throw new Error('The browser could not reach this URL. Check CORS, HTTPS, and network access.', { cause: error });
      });
      const text = await response.text();
      data = {
        status: response.status, statusText: response.statusText, headers: Object.fromEntries(response.headers),
        cookies: [], body: text, sizeBytes: new Blob([text]).size,
        durationMs: Math.round(performance.now() - start), finalUrl: response.url,
      };
    }
    signal?.throwIfAborted();
    return { ok: true, status: 200, data: { ...data, error: undefined as string | undefined } };
  } catch (error) {
    signal?.throwIfAborted();
    return { ok: false, status: 0, data: {
      status: 0, statusText: 'Error', headers: {}, cookies: [], body: '', sizeBytes: 0,
      durationMs: 0, finalUrl: request.url, error: String(error),
    } };
  }
}

function pairs(text: string, delimiter: string): KeyValueItem[] {
  return text.split(/\r?\n/).flatMap(line => {
    const pivot = line.indexOf(delimiter);
    if (pivot < 1) return [];
    return [{
      id: uid('kv'), key: line.slice(0, pivot).trim(), value: line.slice(pivot + 1).trim(),
      enabled: true, description: '',
    }];
  });
}

export function variableRows(text: string) {
  return pairs(text, '=').map(item => ({
    id: item.id, key: item.key, initialValue: item.value, currentValue: item.value, enabled: true, isSecret: false,
  }));
}

export function localProfiles(variables: EnvironmentVariable[] = []): CollectionVariableProfiles {
  return { active: 'Local', Local: variables.map(variable => ({ ...variable })), Production: [] };
}

export function requestProfile(profiles: CollectionVariableProfiles) {
  return { collectionProfile: profiles.active, desktopVariables: profiles[profiles.active] };
}

function migrateCollectionProfiles(state: StudioWorkspace): StudioWorkspace {
  const folderById = new Map(state.folders.map(folder => [folder.id, folder]));
  const legacyPaths = new Map<string, Map<string, string>>();
  for (const folder of state.folders) {
    if (!folder.desktopParent || !folder.desktopPath) continue;
    const paths = legacyPaths.get(folder.desktopParent) ?? new Map<string, string>();
    paths.set(folder.desktopPath, folder.id);
    legacyPaths.set(folder.desktopParent, paths);
  }
  for (const [root, paths] of legacyPaths) {
    function ensurePath(path: string): string {
      const segments = path.split('/');
      const name = segments.pop()!;
      const parent = segments.length ? ensurePath(segments.join('/')) : root;
      const id = paths.get(path) ?? uid('folder');
      const existing = folderById.get(id);
      folderById.set(id, { ...existing, id, name, description: existing?.description ?? '',
        desktopParent: parent, desktopPath: undefined });
      paths.set(path, id);
      return id;
    }
    for (const path of paths.keys()) ensurePath(path);
  }
  const rootOf = (id: string) => folderAncestors(id, folderById)[0]?.id ?? id;
  const seeded = new Set(INITIAL_FOLDERS.map(folder => folder.id));
  const localSandbox = state.environments.find(env => env.id === 'env_local_sandbox') ?? INITIAL_ENVIRONMENTS[0];
  const selected = state.environments.find(env => env.id === state.activeEnvId);
  const profilesById = new Map<string, CollectionVariableProfiles>();
  const folders = Array.from(folderById.values(), folder => {
    if (folder.desktopParent) return folder;
    const fromRequest = state.requests.find(request => rootOf(request.folderId) === folder.id && request.desktopVariables?.length)?.desktopVariables;
    const stored = (folder.desktopCollection as { variables?: string } | undefined)?.variables;
    const legacy = folder.collectionVariables ?? fromRequest ?? (stored ? variableRows(stored) : undefined);
    const fallback = seeded.has(folder.id) ? localSandbox.variables
      : !folder.desktopCollection && selected?.id && !INITIAL_ENVIRONMENTS.some(env => env.id === selected.id) ? selected.variables : [];
    const collectionProfiles = folder.collectionProfiles ?? localProfiles(legacy ?? fallback);
    profilesById.set(folder.id, collectionProfiles);
    return { ...folder, collectionProfiles };
  });
  const requests = state.requests.map(request => {
    const profiles = profilesById.get(rootOf(request.folderId));
    return profiles ? { ...request, ...requestProfile(profiles) } : request;
  });
  return { ...state, folders, requests };
}

function postmanAuthValue(entries: unknown, key: string): string {
  if (Array.isArray(entries)) {
    const match = entries.find(
      (entry): entry is { key?: unknown; value?: unknown } =>
        Boolean(entry && typeof entry === 'object' && (entry as { key?: unknown }).key === key)
    );
    return typeof match?.value === 'string' ? match.value : '';
  }
  if (entries && typeof entries === 'object') {
    const obj = entries as Record<string, unknown>;
    if (obj.key === key && typeof obj.value === 'string') {
      return obj.value;
    }
    const value = obj[key];
    return typeof value === 'string' ? value : '';
  }
  return '';
}

function adaptPostmanRequestExtras(postmanItem: unknown, fallbackBearer: string, fallbackBody: string, headers: KeyValueItem[]) {
  const source = (postmanItem as { request?: Record<string, unknown> } | undefined)?.request;
  let auth: ApiRequest['auth'] = {
    ...DEFAULT_AUTH,
    ...(fallbackBearer ? { type: 'bearer' as const, bearerToken: fallbackBearer } : {}),
  };
  const rawAuth = source?.auth as Record<string, unknown> | undefined;
  if (rawAuth && typeof rawAuth.type === 'string') {
    if (rawAuth.type === 'bearer') {
      const token = postmanAuthValue(rawAuth.bearer, 'token') || fallbackBearer;
      if (token) auth = { ...DEFAULT_AUTH, type: 'bearer', bearerToken: token };
    } else if (rawAuth.type === 'basic') {
      auth = {
        ...DEFAULT_AUTH,
        type: 'basic',
        basicUsername: postmanAuthValue(rawAuth.basic, 'username'),
        basicPassword: postmanAuthValue(rawAuth.basic, 'password'),
      };
    } else if (rawAuth.type === 'apikey') {
      const keyName = postmanAuthValue(rawAuth.apikey, 'key');
      const keyValue = postmanAuthValue(rawAuth.apikey, 'value');
      const keyIn = postmanAuthValue(rawAuth.apikey, 'in') === 'query' ? 'query' : 'header';
      if (keyName) {
        auth = { ...DEFAULT_AUTH, type: 'apikey', apiKeyName: keyName, apiKeyValue: keyValue, apiKeyIn: keyIn };
      }
    }
  }

  let bodyMode: ApiRequest['bodyMode'] = fallbackBody ? 'raw' : 'none';
  let bodyContent = fallbackBody;
  let formBody: KeyValueItem[] = [];
  let multipartBody: MultipartFormItem[] = [];
  let binaryFilePath = '';
  const rawBody = source?.body as Record<string, unknown> | undefined;
  if (rawBody && rawBody.disabled !== true) {
    const mode = typeof rawBody.mode === 'string' ? rawBody.mode : '';
    if (mode === 'formdata') {
      const entries = Array.isArray(rawBody.formdata) ? (rawBody.formdata as Record<string, unknown>[]) : [];
      multipartBody = entries
        .filter((entry) => typeof entry?.key === 'string' && entry.key.trim().length > 0)
        .map((entry) => {
          const isFile = entry.type === 'file';
          const src = Array.isArray(entry.src)
            ? (typeof entry.src[0] === 'string' ? entry.src[0] : '')
            : (typeof entry.src === 'string' ? entry.src : '');
          return {
            id: uid('mp'),
            key: String(entry.key),
            value: isFile ? src : (typeof entry.value === 'string' ? entry.value : ''),
            type: isFile ? 'file' : 'text',
            contentType: typeof entry.contentType === 'string' ? entry.contentType : '',
            description: typeof entry.description === 'string' ? entry.description : '',
            enabled: entry.disabled !== true,
          };
        });
      bodyMode = 'multipart';
      bodyContent = '';
    } else if (mode === 'urlencoded') {
      const entries = Array.isArray(rawBody.urlencoded) ? (rawBody.urlencoded as Record<string, unknown>[]) : [];
      formBody = entries
        .filter((entry) => typeof entry?.key === 'string' && entry.key.trim().length > 0)
        .map((entry) => ({
          id: uid('kv'),
          key: String(entry.key),
          value: typeof entry.value === 'string' ? entry.value : '',
          description: typeof entry.description === 'string' ? entry.description : '',
          enabled: entry.disabled !== true,
        }));
      if (formBody.length > 0) {
        bodyMode = 'form';
        bodyContent = '';
      }
    } else if (mode === 'file') {
      const fileObj = rawBody.file as { src?: unknown } | undefined;
      binaryFilePath = typeof fileObj?.src === 'string' ? fileObj.src : '';
      bodyMode = 'binary';
      bodyContent = '';
    } else if (fallbackBody) {
      const rawOptions = (rawBody.options as { raw?: { language?: unknown } } | undefined)?.raw;
      const lang = typeof rawOptions?.language === 'string' ? rawOptions.language.toLowerCase() : '';
      const hasJsonHeader = headers.some(
        (h) => h.enabled && h.key.toLowerCase() === 'content-type' && h.value.toLowerCase().includes('json')
      );
      const hasXmlHeader = headers.some(
        (h) => h.enabled && h.key.toLowerCase() === 'content-type' && h.value.toLowerCase().includes('xml')
      );
      bodyMode = lang === 'json' || hasJsonHeader ? 'json' : lang === 'xml' || hasXmlHeader ? 'xml' : 'raw';
    }
  }

  return { auth, bodyMode, bodyContent, formBody, multipartBody, binaryFilePath };
}

function postmanScript(postmanItem: unknown, listen: 'prerequest' | 'test'): string | undefined {
  const events = (postmanItem as { event?: Array<{ listen?: unknown; script?: { exec?: unknown } }> } | undefined)?.event;
  if (!Array.isArray(events)) return undefined;
  const match = events.find((event) => event?.listen === listen);
  const exec = match?.script?.exec;
  if (Array.isArray(exec)) {
    const joined = exec.filter((line): line is string => typeof line === 'string').join('\n').trim();
    return joined || undefined;
  }
  return typeof exec === 'string' && exec.trim() ? exec : undefined;
}

function adaptCollection(collection: LegacyCollection, requests: LegacyRequest[]) {
  const root = uid('col');
  const profiles = localProfiles(variableRows(collection.variables ?? ''));
  const folders: CollectionFolder[] = [
    { id: root, name: collection.name, description: collection.docs ?? '', desktopCollection: collection,
      collectionProfiles: profiles },
  ];
  const folderIds = new Map<string, string>();
  function addPath(path: string): string {
    if (!path) return root;
    const existing = folderIds.get(path);
    if (existing) return existing;
    const parts = path.split('/');
    const name = parts.pop()!;
    const parent = addPath(parts.join('/'));
    const id = uid('folder');
    folderIds.set(path, id);
    folders.push({ id, name, description: '', desktopParent: parent });
    return id;
  }
  for (const path of collection.folders) addPath(path);
  const converted = requests.map((request): ApiRequest => {
    const manualHeaders = pairs(request.headers, ':');
    const headerNames = new Set(manualHeaders.map(item => item.key.toLowerCase()));
    const defaults = pairs(collection.headers ?? '', ':').filter(item => !headerNames.has(item.key.toLowerCase()));
    const mergedHeaders = [...defaults, ...manualHeaders];
    const { auth, bodyMode, bodyContent, formBody, multipartBody, binaryFilePath } = adaptPostmanRequestExtras(
      request.postman_item,
      request.bearer,
      request.body,
      mergedHeaders
    );
    return {
      id: uid('req'), folderId: addPath(request.folder),
      name: request.name || request.url, method: request.method as ApiRequest['method'], url: request.url,
      params: parseParamsFromUrl(request.url), headers: mergedHeaders,
      auth,
      bodyMode, bodyContent, formBody,
      ...(multipartBody.length ? { multipartBody } : {}),
      ...(binaryFilePath ? { binaryFilePath } : {}),
      preRequestScript: postmanScript(request.postman_item, 'prerequest') ?? DEFAULT_PRE_REQUEST_SCRIPT,
      postRequestScript: postmanScript(request.postman_item, 'test') ?? DEFAULT_POST_REQUEST_SCRIPT,
      assertions: collection.expected_status ? [{
        id: uid('assert'), enabled: true, source: 'status', property: '', operator: 'equals', expected: collection.expected_status,
      }] : [],
      updatedAt: new Date().toISOString(), ...requestProfile(profiles), postmanItem: request.postman_item,
    };
  });
  const environments: ApiEnvironment[] = Object.entries(collection.environments ?? {}).map(([name, values]) => ({
    id: uid('env'), name: `${collection.name} / ${name}`, description: collection.name,
    variables: variableRows(values),
  }));
  return { folders, requests: converted, environments };
}

export async function importDesktopCollection() {
  const payload = await invoke<Imported | null>('import_collection');
  return payload ? adaptCollection(payload.collection, payload.requests) : null;
}

export async function exportDesktopCollection(id: string, folders: CollectionFolder[], requests: ApiRequest[]) {
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  const selected = byId.get(id);
  if (!selected) return;
  const root = folderAncestors(id, byId)[0] ?? selected;
  const ids = new Map([[root.id, '']]);
  for (const folder of folders) {
    const ancestors = folderAncestors(folder.id, byId);
    if (ancestors[0]?.id !== root.id) continue;
    ids.set(folder.id, [...ancestors.slice(1), folder].map(item => item.name).join('/'));
  }
  const profile = root.collectionProfiles;
  const variables = profile?.[profile.active].filter(item => item.enabled && item.key.trim())
    .map(item => `${item.key}=${item.currentValue ?? item.initialValue}`).join('\n');
  const collection = {
    headers: '', variables: '', expected_status: '', ...root.desktopCollection,
    ...(variables === undefined ? {} : { variables }),
    name: root.name, docs: root.description, folders: [...ids.values()].filter(Boolean),
  };
  return invoke<string | null>('export_collection', {
    collection,
    requests: requests.filter(request => ids.has(request.folderId)).map(request => ({
      name: request.name, method: request.method, url: request.url,
      headers: request.headers.filter(header => header.enabled && header.key.trim())
        .map(header => `${header.key}: ${header.value}`).join('\n'),
      body: request.bodyMode === 'none' ? '' : request.bodyMode === 'form'
        ? request.formBody.filter(item => item.enabled && item.key).map(item =>
          `${encodeURIComponent(item.key)}=${encodeURIComponent(item.value)}`).join('&') : request.bodyContent,
      bearer: '', collection: 0, folder: ids.get(request.folderId) ?? '', postman_item: request.postmanItem,
    })),
  });
}

function removeSampleCollections(workspace: StudioWorkspace): StudioWorkspace {
  const exampleRequests = new Set(INITIAL_REQUESTS.map(request => request.id));
  const exampleFolders = new Map(INITIAL_FOLDERS.map(folder => [folder.id, folder.name]));
  const requests = workspace.requests.filter(request => !exampleRequests.has(request.id));
  const byId = new Map(workspace.folders.map(folder => [folder.id, folder]));
  const preserved = new Set([
    ...workspace.folders.filter(folder => exampleFolders.get(folder.id) !== folder.name).map(folder => folder.id),
    ...requests.map(request => request.folderId),
  ]);
  for (const id of [...preserved]) {
    for (const ancestor of folderAncestors(id, byId)) preserved.add(ancestor.id);
  }
  const usedNames = new Set(workspace.folders.map(folder => folder.name));
  let nextName = 1;
  const folders = workspace.folders.filter(folder => preserved.has(folder.id)).map(folder => {
    if (exampleFolders.get(folder.id) !== folder.name) return folder;
    let name: string;
    do { name = `Migrated Collection ${nextName++}`; } while (usedNames.has(name));
    usedNames.add(name);
    return { ...folder, name };
  });
  return { ...workspace, requests, folders, history: workspace.history.filter(entry => !exampleRequests.has(entry.requestId)) };
}

export async function loadDesktopWorkspace(): Promise<StudioWorkspace> {
  const { workspace: saved, session } = await invoke<{ workspace: StudioWorkspace | null; session: string }>('drive_load_workspace');
  if (saved) return { ...migrateCollectionProfiles(removeSampleCollections(saved)), driveSession: session };
  const migration = await invoke<{ workspace?: StudioWorkspace; legacy?: LegacyWorkspace } | null>('load_legacy_migration');
  const state = migration?.workspace ? removeSampleCollections(migration.workspace)
    : { folders: [], requests: [], environments: [], activeEnvId: '', history: [] } as StudioWorkspace;
  if (migration?.legacy) {
    const legacy = migration.legacy;
    for (const [index, collection] of legacy.collections.entries()) {
      const requests = legacy.requests.filter(request => request.collection === index);
      if (!requests.length && collection.name === 'Local collection' && !collection.docs && !collection.variables
        && !collection.headers && !collection.folders.length && !Object.keys(collection.environments ?? {}).length) continue;
      const adapted = adaptCollection(collection, requests);
      state.folders.push(...adapted.folders);
      state.requests.push(...adapted.requests);
      state.environments.push(...adapted.environments);
    }
  }
  const workspace = { ...migrateCollectionProfiles(state), driveSession: session };
  await saveDesktopWorkspace(workspace);
  return workspace;
}

export function saveDesktopWorkspace({ driveSession, ...workspace }: StudioWorkspace) {
  if (!isTauri()) {
    if (isWebMirrorActive()) {
      return pushWebMirrorWorkspace(workspace).then(() => undefined);
    }
    return saveWebWorkspace(workspace, driveSession);
  }
  return invoke<void>('drive_save_workspace', { workspace, session: driveSession });
}

export async function loadWebWorkspace() {
  return migrateCollectionProfiles(removeSampleCollections(await connectWebWorkspace()));
}
