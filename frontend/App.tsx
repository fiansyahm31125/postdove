import { OperationResultDialog, type OperationResult } from './components/OperationResultDialog';
import { CollectionVariablesDialog } from './components/CollectionVariablesDialog';
import { VariableEditor, VariableValue } from './components/VariableEditor';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { LanPanel, type LanStatus, type OnlineRequestConfig, type SharedSnapshot } from './components/LanPanel';
import { OnlinePanel, type InvitationSnapshot, type OnlineInvitation, type OnlinePairing } from './components/OnlinePanel';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Bell,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  Cloud,
  Columns2,
  Cookie,
  FolderTree,
  Globe,
  History,
  LogOut,
  Menu,
  Network,
  PanelLeft,
  Play,
  Plus,
  Rows2,
  Save,
  Search,
  Send,
  Server,
  Settings,
  Share2,
  Terminal,
  Unplug,
  User,
  Wrench,
  X,
} from 'lucide-react';
import type {
  ActiveScreen,
  ApiEnvironment,
  ApiRequest,
  ApiResponse,
  CollectionFolder,
  CollectionVariableProfiles,
  DevConsoleEntry,
  DevNetworkEntry,
  EnvironmentVariable,
  GoogleAccountProfile,
  HistoryEntry,
  HttpMethod,
  KeyValueItem,
  McpConfigPatch,
  McpLogEntry,
  McpSelfTestResult,
  McpStatus,
  SplitOrientation,
  StoredCookie,
  TestCase,
  TestEvidenceImage,
  TestRun,
  TestScenario,
  TestScenarioAttachment,
} from './types/api';
import {
  buildUrlWithParams,
  evaluateAssertions,
  environmentForRequest,
  extractTemplateVariables,
  parseCurlCommand,
  parseParamsFromUrl,
  parseSetCookies,
  resolveRequestPayload,
  uid,
} from './utils/httpUtils';
import { METHOD_STYLES, MethodBadge } from './components/MethodBadge';
import { executeDesktop, exportDesktopCollection, importDesktopCollection, localProfiles, requestProfile, saveDesktopWorkspace, type StudioWorkspace } from './main';
import { COLOR_MODES, resolveAppearance, STYLES } from './themes';
import { DEFAULT_POST_REQUEST_SCRIPT, DEFAULT_PRE_REQUEST_SCRIPT, runRequestScript } from './utils/requestScript';
import { Sidebar } from './components/Sidebar';
import { RequestPane } from './components/RequestPane';
import { ResponsePane } from './components/ResponsePane';
import { EnvironmentsView } from './components/EnvironmentsView';
import { duplicateFolderTree, folderAncestors, folderSubtree, MAX_FOLDER_DEPTH, toggleFolderSharingTree, type FolderDropPosition } from './utils/folderTree';
import { WindowTitleControls } from './components/WindowTitleControls';
import { WebModeControl } from './components/WebModeControl';
import { CookieManagerModal } from './components/CookieManagerModal';
import { DevToolsDrawer, type DevToolsTab } from './components/DevToolsDrawer';
import { CommandPalette, ImportCurlModal } from './components/CommandPalette';
import { buildCookieHeader, mergeCapturedCookies } from './utils/cookieJar';
import { hydrateResponsesById, serializeHistoryForWorkspace, serializeResponsesForWorkspace } from './utils/responsePersistence';
import { applyScenarioToRequest, mergeScenarioEnvironment, upsertScenarioEvidenceImage } from './utils/testScenarios';
import { fetchWebMirrorWorkspace, getLastPushedMirrorVersion, subscribeWebMirrorEvents } from './utils/webMirror';
import { parseOnlineConflict } from './utils/onlineConflict';
import {
  addWebSavedInvitation,
  getWebProfile,
  isWebDriveConnected,
  reconnectWebDrive,
  webDrivePairings,
  webFirebaseAccept,
  webFirebaseConfigured,
  webFirebaseDismiss,
  webFirebaseInvitations,
  webOutgoingEdits,
  webPushLocalRequest,
  webReadSharedSnapshot,
  webSaveSharedRequest,
} from './webDrive';
import { ENTER_KEY, MOD_KEY } from './utils/shortcuts';
import { useStableCallback } from './utils/useStableCallback';

// Screens other than the Workbench load on first use, so start-up parses less code.
const TestRunnerView = lazy(() => import('./components/TestRunnerView').then(m => ({ default: m.TestRunnerView })));
const TestRailView = lazy(() => import('./components/TestRailView').then(m => ({ default: m.TestRailView })));
const HistoryView = lazy(() => import('./components/HistoryView').then(m => ({ default: m.HistoryView })));
const McpView = lazy(() => import('./components/McpView').then(m => ({ default: m.McpView })));

type VariableEdit = {
  name: string;
  source: string;
  variable?: EnvironmentVariable;
  scope: { environment: string } | { folder: string };
};

type AppNotification = {
  id: string;
  kind: 'conflict' | 'sync' | 'info';
  title: string;
  detail: string;
  email?: string;
  timestamp: number;
  read: boolean;
  requestId?: string;
};

function ScreenLoading() {
  return (
    <div role="status" className="grid h-full place-items-center text-[12px] text-ui-muted">Loading…</div>
  );
}

const LAYOUT_KEY = 'postdove.layout.v1';

function readSavedLayout(): { sidebarOpen: boolean; sidebarWidth: number; splitOrientation: SplitOrientation; splitRatio: number } {
  const fallback = { sidebarOpen: true, sidebarWidth: 258, splitOrientation: 'horizontal' as SplitOrientation, splitRatio: 0.5 };
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null') as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') return fallback;
    return {
      sidebarOpen: typeof raw.sidebarOpen === 'boolean' ? raw.sidebarOpen : fallback.sidebarOpen,
      sidebarWidth: typeof raw.sidebarWidth === 'number' && raw.sidebarWidth >= 180 && raw.sidebarWidth <= 640
        ? raw.sidebarWidth : fallback.sidebarWidth,
      splitOrientation: raw.splitOrientation === 'vertical' || raw.splitOrientation === 'horizontal'
        ? raw.splitOrientation : fallback.splitOrientation,
      splitRatio: typeof raw.splitRatio === 'number' && raw.splitRatio >= 0.15 && raw.splitRatio <= 0.85
        ? raw.splitRatio : fallback.splitRatio,
    };
  } catch {
    return fallback;
  }
}

function enabledVariable(variables: EnvironmentVariable[] | undefined, name: string) {
  return variables?.findLast(variable => variable.enabled && variable.key.trim() === name);
}

function onlineRequestConfig(source: SharedSnapshot['requests'][number]): Required<OnlineRequestConfig> {
  const makeRows = (keys: string[]) => keys.map((key, index) => ({
    id: `${source.id}/${index}`, key, value: '', description: '', enabled: false,
  }));
  return {
    params: makeRows(source.parameters), headers: makeRows(source.headers),
    auth: { type: 'none', bearerToken: '', apiKeyName: '', apiKeyValue: '', apiKeyIn: 'header', basicUsername: '', basicPassword: '' },
    bodyMode: 'none', bodyContent: '', formBody: [], assertions: [],
    ...source.onlineConfig,
  };
}

function buildEditActionLabel(
  draft: Pick<ApiRequest, 'name' | 'method' | 'url' | 'headers' | 'params' | 'auth' | 'bodyMode' | 'bodyContent' | 'formBody' | 'assertions'>,
  base?: {
    name?: string;
    method?: string;
    url?: string;
    headers?: string[];
    parameters?: string[];
    onlineConfig?: OnlineRequestConfig;
  },
): string {
  const parts: string[] = [];
  if (base) {
    if (draft.name !== base.name) parts.push('Name');
    if (draft.method !== base.method) parts.push('Method');
    if (draft.url.split(/[?#]/, 1)[0] !== (base.url ?? '').split(/[?#]/, 1)[0]) parts.push('URL');
    const prevConfig = onlineRequestConfig({
      id: '',
      folderId: '',
      name: base.name ?? '',
      method: base.method ?? 'GET',
      url: base.url ?? '',
      headers: base.headers ?? [],
      parameters: base.parameters ?? [],
      onlineConfig: base.onlineConfig,
    });
    if (JSON.stringify(draft.headers) !== JSON.stringify(prevConfig.headers)) parts.push('Headers');
    if (JSON.stringify(draft.params) !== JSON.stringify(prevConfig.params)) parts.push('Params');
    if (JSON.stringify(draft.auth) !== JSON.stringify(prevConfig.auth)) parts.push('Auth');
    if (
      draft.bodyMode !== prevConfig.bodyMode
      || draft.bodyContent !== prevConfig.bodyContent
      || JSON.stringify(draft.formBody) !== JSON.stringify(prevConfig.formBody)
    ) {
      parts.push('Body');
    }
    if (JSON.stringify(draft.assertions) !== JSON.stringify(prevConfig.assertions)) parts.push('Assertions');
  }
  const suffix = parts.length ? ` (${parts.join(', ')})` : '';
  return `Edited ${draft.method} "${draft.name}"${suffix}`;
}

type OutgoingEditItem = {
  request: SharedSnapshot['requests'][number];
  fields: string[];
  revision: string;
  email?: string;
  action?: string;
  updatedAt?: number;
  clientId?: string;
  fileId?: string;
  pairingEmail?: string;
};

function mergeOutgoingRows(rows: KeyValueItem[], keys: string[], ignoreCase = false) {
  const canonical = (key: string) => ignoreCase ? key.toLowerCase() : key;
  const used = new Set<string>();
  const next = keys.map(key => {
    const match = rows.find(row => !used.has(row.id) && canonical(row.key) === canonical(key));
    if (match) {
      used.add(match.id);
      return { ...match, key };
    }
    return { id: uid('row'), key, value: '', description: '', enabled: false };
  });
  return [...next, ...rows.filter(row => !row.enabled && !used.has(row.id))];
}

function applyOutgoingEditToRequest(request: ApiRequest, edit: OutgoingEditItem): ApiRequest {
  const remote = edit.request;
  const method = remote.method.toUpperCase() as HttpMethod;
  const fields = new Set(edit.fields);
  const headers = remote.onlineConfig?.headers ?? (fields.has('headers') ? mergeOutgoingRows(request.headers, remote.headers, true) : request.headers);
  const params = remote.onlineConfig?.params ?? (fields.has('parameters') ? mergeOutgoingRows(request.params, remote.parameters) : request.params);
  let url = request.url;
  if (fields.has('url') && remote.url !== request.url.split(/[?#]/, 1)[0]) {
    url = remote.url + request.url.slice(request.url.split(/[?#]/, 1)[0].length);
  }
  if (remote.onlineConfig?.params || (fields.has('parameters') && params !== request.params)) {
    url = buildUrlWithParams(url, params);
  }
  return {
    ...request,
    ...remote.onlineConfig,
    headers,
    params,
    url,
    name: fields.has('name') ? remote.name : request.name,
    method: fields.has('method') && Object.hasOwn(METHOD_STYLES, method) ? method : request.method,
    appliedOnlineRevision: edit.revision,
    updatedAt: new Date().toISOString(),
  };
}

export default function App({
  initial,
  onLogout,
  updateControl,
  webMirror = false,
}: {
  initial: StudioWorkspace;
  onLogout: () => void;
  updateControl?: React.ReactNode;
  webMirror?: boolean;
}) {
  const [appearance, setAppearance] = useState(() => resolveAppearance(initial.appearance, initial.theme));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsDialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    document.documentElement.dataset.mode = appearance.mode;
    document.documentElement.dataset.style = appearance.style;
  }, [appearance]);
  const [activeScreen, setActiveScreen] = useState<ActiveScreen>('workbench');
  const [folders, setFolders] = useState<CollectionFolder[]>(initial.folders);
  const [requests, setRequests] = useState<ApiRequest[]>(initial.requests);
  const [environments, setEnvironments] = useState<ApiEnvironment[]>(initial.environments);
  const [environmentDrafts, setEnvironmentDrafts] = useState<Record<string, ApiEnvironment>>({});
  const [activeEnvId, setActiveEnvId] = useState<string>(initial.activeEnvId);
  const [history, setHistory] = useState<HistoryEntry[]>(initial.history);
  const [testScenarios, setTestScenarios] = useState<TestScenario[]>(initial.testScenarios ?? []);
  const [testCases, setTestCases] = useState<TestCase[]>(initial.testCases ?? []);
  const [testRuns, setTestRuns] = useState<TestRun[]>(initial.testRuns ?? []);
  const [activeScenarioId, setActiveScenarioId] = useState<string>('');

  // Workbench tabs & drafts
  const [openTabIds, setOpenTabIds] = useState<string[]>(() => [
    initial.requests[0]?.id,
    initial.requests[1]?.id,
  ].filter(Boolean) as string[]);
  const tabStripRef = useRef<HTMLDivElement>(null);
  const [activeRequestId, setActiveRequestId] = useState<string | null>(
    initial.requests[0]?.id || null
  );
  const [drafts, setDrafts] = useState<Record<string, ApiRequest>>({});
  const [responsesById, setResponsesById] = useState<Record<string, ApiResponse>>(() =>
    hydrateResponsesById(initial.responsesById, initial.history, initial.requests)
  );
  const [loadingRequestId, setLoadingRequestId] = useState<string | null>(null);

  // Layout & responsive state
  // Keep the active request's tab visible: picking a request from the sidebar (or
  // opening one from History) must never leave the strip showing only other tabs.
  useEffect(() => {
    const strip = tabStripRef.current;
    if (!strip || !activeRequestId) return;
    const tab = Array.from(strip.querySelectorAll<HTMLElement>('[data-tab-id]'))
      .find((element) => element.dataset.tabId === activeRequestId);
    if (!tab) return;
    const left = tab.offsetLeft;
    const right = left + tab.offsetWidth;
    if (left < strip.scrollLeft) strip.scrollLeft = left;
    else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth;
  }, [activeRequestId, openTabIds, activeScreen]);

  const savedLayout = useMemo(readSavedLayout, []);
  const [sidebarOpen, setSidebarOpen] = useState(savedLayout.sidebarOpen);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(savedLayout.sidebarWidth);
  const [splitOrientation, setSplitOrientation] = useState<SplitOrientation>(savedLayout.splitOrientation);
  const [splitRatio, setSplitRatio] = useState(savedLayout.splitRatio);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(LAYOUT_KEY, JSON.stringify({ sidebarOpen, sidebarWidth, splitOrientation, splitRatio }));
      } catch {
        // storage full or blocked: layout simply isn't remembered
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [sidebarOpen, sidebarWidth, splitOrientation, splitRatio]);
  const [isCompactViewport, setIsCompactViewport] = useState(
    typeof window !== 'undefined' ? window.innerWidth < 1024 : false
  );

  // Floating overlays
  const [collectionEdit, setCollectionEdit] = useState<string>();
  const [variableEdit, setVariableEdit] = useState<VariableEdit>();
  const [lanOpen, setLanOpen] = useState(false);
  const [onlineOpen, setOnlineOpen] = useState(false);
  const [notifMenuOpen, setNotifMenuOpen] = useState(false);
  const [pairings, setPairings] = useState<OnlinePairing[]>([]);
  const [pairingError, setPairingError] = useState('');
  const [pairingsLoaded, setPairingsLoaded] = useState(false);
  const onlineClientId = useRef<string>(
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : uid('client'),
  );
  const alertedConflictKeys = useRef<Set<string>>(new Set());
  const lockedFolderIds = useMemo(() => new Set(pairings.flatMap(pairing => pairing.folderIds)), [pairings]);
  const knownEditAt = useMemo(() => {
    const map: Record<string, number> = {};
    for (const req of requests) {
      if (!req.appliedOnlineRevision) continue;
      const prefix = req.appliedOnlineRevision.split('-', 1)[0];
      const stamp = Number(prefix);
      if (Number.isFinite(stamp) && stamp > 0) {
        map[req.id] = stamp;
      }
    }
    return map;
  }, [requests]);
  const refreshPairings = useCallback(async () => {
    if (webMirror && !isTauri()) {
      setPairings([]);
      setPairingError('');
      setPairingsLoaded(true);
      return;
    }
    try {
      const list = isTauri()
        ? await invoke<OnlinePairing[]>('drive_pairings')
        : await webDrivePairings();
      setPairings(list);
      setPairingError('');
      setPairingsLoaded(true);
    } catch (error) {
      setPairingError(`Could not load online pairings: ${String(error)}`);
    }
  }, [webMirror]);
  useEffect(() => {
    void refreshPairings();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshPairings();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [onlineOpen, refreshPairings]);
  const [manualOnlineSnapshot, setManualOnlineSnapshot] = useState<SharedSnapshot>();
  const [driveConnected, setDriveConnected] = useState(() => (!isTauri() ? isWebDriveConnected() : false));
  const [invitationSnapshots, setInvitationSnapshots] = useState<Record<string, InvitationSnapshot>>({});
  const readySnapshots = useRef<Record<string, InvitationSnapshot>>({});
  // Desktop reads shared collections through the Firestore relay, so it keeps
  // refreshing them even when the Drive scope was never granted.
  useEffect(() => {
    readySnapshots.current = driveConnected || isTauri() ? invitationSnapshots : {};
  }, [driveConnected, invitationSnapshots]);
  const [invitations, setInvitations] = useState<OnlineInvitation[]>([]);
  const pendingInvitations = invitations.filter(invitation => !invitation.accepted).length;
  const [invitationError, setInvitationError] = useState('');
  useEffect(() => {
    if (!isTauri()) {
      setDriveConnected(isWebDriveConnected());
      return;
    }
    let active = true;
    invoke<boolean>('google_drive_connected').then(connected => {
      if (active) setDriveConnected(connected);
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!driveConnected && !isTauri()) return;
    const jobs = invitations.filter(invitation => invitation.accepted && !invitationSnapshots[invitation.id]);
    if (!jobs.length) return;
    const loading: InvitationSnapshot = { status: 'loading' };
    setInvitationSnapshots(current => ({
      ...current, ...Object.fromEntries(jobs.map(invitation => [invitation.id, loading])),
    }));
    for (const invitation of jobs) {
      const finish = (result: InvitationSnapshot) => setInvitationSnapshots(current =>
        current[invitation.id] === loading ? { ...current, [invitation.id]: result } : current);
      const reader = isTauri()
        ? invoke<SharedSnapshot>('drive_read', { link: invitation.link })
        : webReadSharedSnapshot(invitation.link);
      reader
        .then(snapshot => finish({ status: 'ready', snapshot }))
        .catch(error => finish({ status: 'failed', error: String(error) }));
    }
  }, [driveConnected, invitations, invitationSnapshots]);
  const onlineSnapshot = useMemo(() => {
    const folders = [...(manualOnlineSnapshot?.folders ?? [])];
    const requests = [...(manualOnlineSnapshot?.requests ?? [])];
    for (const invitation of invitations) {
      const load = invitationSnapshots[invitation.id];
      if (!invitation.accepted || load?.status !== 'ready') continue;
      const key = (id: string) => `${invitation.id}/${id}`;
      folders.push(...load.snapshot.folders.map(folder => ({
        ...folder,
        id: key(folder.id),
        desktopParent: folder.desktopParent ? key(folder.desktopParent) : null,
        sharedBy: invitation.sender,
      })));
      requests.push(...load.snapshot.requests.map(request => ({
        ...request, id: key(request.id), folderId: key(request.folderId),
      })));
    }
    return folders.length ? { folders, requests } : undefined;
  }, [manualOnlineSnapshot, invitations, invitationSnapshots]);
  function forgetInvitationSnapshot(id: string) {
    setInvitationSnapshots(current => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  }

  const syncOnlineWithDrive = useCallback(async () => {
    try {
      if (isTauri()) {
        let connectedNow = await invoke<boolean>('google_drive_connected');
        if (!connectedNow) {
          const profile = await invoke<GoogleAccountProfile>('google_login', { drive: true });
          setAccountProfile(profile);
          connectedNow = true;
        }
      } else {
        if (!isWebDriveConnected()) {
          const profile = await reconnectWebDrive();
          if (profile) setAccountProfile(profile);
        }
      }
      setDriveConnected(true);
      await refreshPairings();
      const current = isTauri()
        ? await invoke<OnlineInvitation[]>('firebase_invitations')
        : await webFirebaseInvitations();
      setInvitations(current);
      setInvitationError('');
      const ids = new Set(current.map(inv => inv.id));
      const reloadedEntries = await Promise.all(
        current
          .filter(inv => inv.accepted)
          .map(async (inv) => {
            try {
              const snapshot = isTauri()
                ? await invoke<SharedSnapshot>('drive_read', { link: inv.link })
                : await webReadSharedSnapshot(inv.link);
              return [inv.id, { status: 'ready', snapshot } as InvitationSnapshot] as const;
            } catch (err) {
              return [inv.id, { status: 'failed', error: String(err) } as InvitationSnapshot] as const;
            }
          })
      );
      setInvitationSnapshots(prev => {
        const filtered = Object.fromEntries(
          Object.entries(prev).filter(([id]) => ids.has(id))
        );
        return { ...filtered, ...Object.fromEntries(reloadedEntries) };
      });
    } catch (error) {
      const stillConnected = isTauri()
        ? await invoke<boolean>('google_drive_connected').catch(() => false)
        : isWebDriveConnected();
      setDriveConnected(stillConnected);
      throw error;
    }
  }, [refreshPairings]);
  useEffect(() => {
    let active = true;
    let timer: number;
    async function refresh() {
      try {
        if (!document.hidden && (isTauri() || isWebDriveConnected())) {
          const current = isTauri()
            ? await invoke<OnlineInvitation[]>('firebase_invitations')
            : await webFirebaseInvitations();
          if (active) {
            setInvitations(current);
            setInvitationError('');
            const ids = new Set(current.map(invitation => invitation.id));
            setInvitationSnapshots(previous => {
              const entries = Object.entries(previous);
              return entries.some(([id]) => !ids.has(id))
                ? Object.fromEntries(entries.filter(([id]) => ids.has(id)))
                : previous;
            });
            for (const invitation of current) {
              const previous = readySnapshots.current[invitation.id];
              if (!invitation.accepted || previous?.status !== 'ready') continue;
              const reader = isTauri()
                ? invoke<SharedSnapshot>('drive_read', { link: invitation.link })
                : webReadSharedSnapshot(invitation.link);
              void reader.then(snapshot => {
                if (!active) return;
                // Detect remote changes affecting active unsaved drafts
                for (const [draftId, draftReq] of Object.entries(draftsForSync.current)) {
                  if (!draftId.startsWith(`${invitation.id}/`)) continue;
                  const base = onlineEditBase.current.get(draftId);
                  if (!base) continue;
                  const rawId = draftId.slice(invitation.id.length + 1);
                  const remoteReq = snapshot.requests.find(item => item.id === rawId);
                  const sameBaseFields = remoteReq
                    && remoteReq.name === base.name
                    && remoteReq.method === base.method
                    && remoteReq.url === base.url
                    && JSON.stringify(remoteReq.headers) === JSON.stringify(base.headers)
                    && JSON.stringify(remoteReq.parameters) === JSON.stringify(base.parameters)
                    && JSON.stringify(onlineRequestConfig({ ...remoteReq, id: draftId })) === JSON.stringify(onlineRequestConfig(base));
                  const remoteStamp = remoteReq?.lastEdit?.updatedAt ?? snapshot.snapshotUpdatedAt ?? 0;
                  const baseStamp = base.lastEdit?.updatedAt ?? 0;
                  const fromThisWindow = remoteReq?.lastEdit?.clientId === onlineClientId.current;
                  if (remoteReq && sameBaseFields && remoteStamp <= baseStamp) continue;
                  if (fromThisWindow) continue;
                  const conflictKey = `inv:${draftId}:${remoteStamp || (remoteReq ? 'changed' : 'removed')}`;
                  if (alertedConflictKeys.current.has(conflictKey)) continue;
                  alertedConflictKeys.current.add(conflictKey);
                  const authorEmail = remoteReq?.lastEdit?.email ?? snapshot.snapshotUpdatedBy ?? invitation.sender;
                  const userAction = remoteReq?.lastEdit?.action
                    ?? snapshot.snapshotUpdatedAction
                    ?? (remoteReq ? `Edited ${remoteReq.method} "${remoteReq.name}"` : `Updated collection "${draftReq.name}"`);
                  const applyRemoteSnapshot = () => {
                    setInvitationSnapshots(loads => ({ ...loads, [invitation.id]: { status: 'ready', snapshot } }));
                    onlineEditBase.current.delete(draftId);
                    setDrafts(curr => {
                      const next = { ...curr };
                      delete next[draftId];
                      return next;
                    });
                  };
                  openConflictAlertRef.current({
                    action: `Save "${draftReq.name}" to Google Drive`,
                    email: authorEmail,
                    userAction,
                    targetName: draftReq.name,
                    updatedAt: remoteStamp || undefined,
                    onOverwrite: remoteReq
                      ? () => saveOnlineRequestRef.current(draftId, draftsForSync.current[draftId] ?? draftReq, base, true)
                      : undefined,
                    onLoadLatest: applyRemoteSnapshot,
                  });
                }
                setInvitationSnapshots(loads => loads[invitation.id] === previous
                  ? { ...loads, [invitation.id]: { status: 'ready', snapshot } }
                  : loads);
              }).catch(() => {});
            }
          }
        }
      } catch (error) {
        if (active) setInvitationError(String(error));
      } finally {
        if (active) {
          timer = window.setTimeout(refresh, 10_000);
        }
      }
    }
    void refresh();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [onlineOpen, notifMenuOpen]);
  const [lanSharing, setLanSharing] = useState<boolean>();
  const [viewerAddress, setViewerAddress] = useState<string | null>(null);
  const [sharedSnapshot, setSharedSnapshot] = useState<SharedSnapshot>();
  const [mcpStatus, setMcpStatus] = useState<McpStatus | null>(null);
  const [mcpBusy, setMcpBusy] = useState(false);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpSelfTest, setMcpSelfTest] = useState<McpSelfTestResult | null>(null);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    const unlisteners: Array<() => void> = [];

    invoke<McpStatus>('mcp_status')
      .then((next) => {
        if (active) setMcpStatus(next);
      })
      .catch(() => {});

    void Promise.all([
      listen<McpStatus>('mcp://status-changed', (ev) => {
        if (active) setMcpStatus(ev.payload);
      }),
      listen<McpLogEntry>('mcp://log-added', (ev) => {
        if (!active) return;
        setMcpStatus((curr) =>
          curr
            ? {
                ...curr,
                logs: [ev.payload, ...curr.logs.filter((l) => l.id !== ev.payload.id)].slice(0, 100),
              }
            : curr
        );
      }),
      listen<HistoryEntry>('mcp://history-recorded', (ev) => {
        if (!active) return;
        const incoming = ev.payload;
        if (incoming.requestId && incoming.response) {
          setResponsesById((prev) => ({ ...prev, [incoming.requestId]: incoming.response }));
        }
        setHistory((prev) => [
          {
            ...incoming,
            requestHeaders: incoming.requestHeaders ?? {},
            requestBody: incoming.requestBody ?? '',
            environmentName: incoming.environmentName ?? 'MCP',
          },
          ...prev,
        ]);
      }),
      listen<{
        action: string;
        folder?: CollectionFolder;
        folderId?: string;
        deletedFolderIds?: string[];
        clonedFolders?: CollectionFolder[];
        clonedRequests?: ApiRequest[];
        clonedScenarios?: TestScenario[];
        request?: ApiRequest;
        requestId?: string;
        scenario?: TestScenario;
        scenarioId?: string;
        image?: TestEvidenceImage;
        imageId?: string;
        stage?: string;
        attachment?: TestScenarioAttachment;
        attachmentId?: string;
        environment?: ApiEnvironment;
        environmentId?: string;
        setActive?: boolean;
        nextActiveEnvId?: string;
        testCase?: TestCase;
        testCaseId?: string;
        key?: string;
        value?: string;
        isSecret?: boolean;
      }>('mcp://workspace-mutated', (ev) => {
        if (!active) return;
        const payload = ev.payload;
        if (payload.action === 'attach_scenario_image' && payload.scenarioId && payload.image) {
          const { scenarioId, image } = payload;
          markChange('Attach scenario image via MCP');
          setTestScenarios((prev) =>
            prev.map((s) => {
              if (s.id !== scenarioId) return s;
              const existing = s.evidenceImages ?? [];
              if (existing.some((img) => img.id === image.id)) return s;
              return { ...s, evidenceImages: upsertScenarioEvidenceImage(existing, image) };
            })
          );
        } else if (payload.action === 'delete_scenario_image' && payload.scenarioId) {
          const { scenarioId, stage, imageId } = payload;
          markChange('Delete scenario image via MCP');
          setTestScenarios((prev) =>
            prev.map((s) => {
              if (s.id !== scenarioId) return s;
              const nextImgs = (s.evidenceImages ?? []).filter((img) => {
                if (imageId && img.id === imageId) return false;
                if (stage) {
                  const want = stage.toLowerCase() === 'before' ? 'before' : 'after';
                  const cur = img.stage === 'before' ? 'before' : 'after';
                  if (cur === want) return false;
                }
                return true;
              });
              return { ...s, evidenceImages: nextImgs };
            })
          );
        } else if (payload.action === 'attach_scenario_attachment' && payload.scenarioId && payload.attachment) {
          const { scenarioId, attachment } = payload;
          markChange('Attach scenario file/link via MCP');
          setTestScenarios((prev) =>
            prev.map((s) => {
              if (s.id !== scenarioId) return s;
              const existing = s.attachments ?? [];
              if (existing.some((a) => a.id === attachment.id)) return s;
              return { ...s, attachments: [...existing, attachment] };
            })
          );
        } else if (payload.action === 'delete_scenario_attachment' && payload.scenarioId && payload.attachmentId) {
          const { scenarioId, attachmentId } = payload;
          markChange('Delete scenario attachment via MCP');
          setTestScenarios((prev) =>
            prev.map((s) =>
              s.id === scenarioId
                ? { ...s, attachments: (s.attachments ?? []).filter((a) => a.id !== attachmentId) }
                : s
            )
          );
        } else if (payload.action === 'create_scenario' && payload.scenario) {
          const created = payload.scenario;
          markChange('Create test scenario via MCP');
          setTestScenarios((prev) => (prev.some((s) => s.id === created.id) ? prev : [...prev, created]));
        } else if (payload.action === 'update_scenario' && payload.scenario) {
          const updated = payload.scenario;
          markChange('Update test scenario via MCP');
          setTestScenarios((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
        } else if (payload.action === 'delete_scenario' && payload.scenarioId) {
          const targetId = payload.scenarioId;
          markChange('Delete test scenario via MCP');
          setTestScenarios((prev) => prev.filter((s) => s.id !== targetId));
        } else if (payload.action === 'create_collection' && payload.folder) {
          const created = payload.folder;
          markChange(created.desktopParent ? 'Create folder via MCP' : 'Create collection via MCP');
          setFolders((prev) =>
            prev.some((f) => f.id === created.id)
              ? prev
              : [
                  ...prev,
                  created.desktopParent
                    ? created
                    : { ...created, collectionProfiles: created.collectionProfiles ?? localProfiles() },
                ]
          );
        } else if (payload.action === 'rename_collection' && payload.folder) {
          const updated = payload.folder;
          markChange(updated.desktopParent ? 'Rename folder via MCP' : 'Rename collection via MCP');
          setFolders((prev) =>
            prev.map((f) =>
              f.id === updated.id
                ? { ...f, name: updated.name, ...(updated.description !== undefined ? { description: updated.description } : {}) }
                : f
            )
          );
        } else if (payload.action === 'move_collection' && payload.folder) {
          const moved = payload.folder;
          markChange('Move folder via MCP');
          setFolders((prev) =>
            prev.map((f) =>
              f.id === moved.id ? { ...f, desktopParent: moved.desktopParent ?? undefined } : f
            )
          );
        } else if (payload.action === 'duplicate_collection' && payload.clonedFolders?.length) {
          const clonedFolders = payload.clonedFolders;
          const clonedRequests = payload.clonedRequests ?? [];
          const clonedScenarios = payload.clonedScenarios ?? [];
          markChange('Duplicate collection via MCP');
          setFolders((prev) => {
            const seen = new Set(prev.map((f) => f.id));
            return [...prev, ...clonedFolders.filter((f) => !seen.has(f.id))];
          });
          if (clonedRequests.length > 0) {
            setRequests((prev) => {
              const seen = new Set(prev.map((r) => r.id));
              return [...prev, ...clonedRequests.filter((r) => !seen.has(r.id))];
            });
          }
          if (clonedScenarios.length > 0) {
            setTestScenarios((prev) => {
              const seen = new Set(prev.map((s) => s.id));
              return [...prev, ...clonedScenarios.filter((s) => !seen.has(s.id))];
            });
          }
        } else if (payload.action === 'delete_collection' && payload.folderId) {
          const deletedSet = new Set(payload.deletedFolderIds?.length ? payload.deletedFolderIds : [payload.folderId]);
          markChange('Delete collection via MCP');
          setFolders((prev) => prev.filter((f) => !deletedSet.has(f.id)));
          setRequests((prev) => {
            const removedReqIds = new Set(prev.filter((r) => deletedSet.has(r.folderId)).map((r) => r.id));
            if (removedReqIds.size > 0) {
              setOpenTabIds((tabs) => tabs.filter((id) => !removedReqIds.has(id)));
              setDrafts((d) => {
                const copy = { ...d };
                for (const id of removedReqIds) delete copy[id];
                return copy;
              });
            }
            return prev.filter((r) => !deletedSet.has(r.folderId));
          });
          setTestScenarios((prev) => prev.filter((s) => !deletedSet.has(s.folderId)));
        } else if (payload.action === 'create_request' && payload.request) {
          const created = payload.request;
          markChange('Create request via MCP');
          setRequests((prev) => (prev.some((r) => r.id === created.id) ? prev : [...prev, created]));
        } else if (payload.action === 'duplicate_request' && payload.request) {
          const duplicated = payload.request;
          markChange('Duplicate request via MCP');
          setRequests((prev) => (prev.some((r) => r.id === duplicated.id) ? prev : [...prev, duplicated]));
        } else if (payload.action === 'update_request' && payload.request) {
          const updated = payload.request;
          markChange('Update request via MCP');
          setRequests((prev) => prev.map((r) => (r.id === updated.id ? { ...r, ...updated } : r)));
          setDrafts((prev) =>
            prev[updated.id] ? { ...prev, [updated.id]: { ...prev[updated.id], ...updated } } : prev
          );
        } else if (payload.action === 'delete_request' && payload.requestId) {
          const targetId = payload.requestId;
          markChange('Delete request via MCP');
          setRequests((prev) => prev.filter((r) => r.id !== targetId));
          setOpenTabIds((tabs) => tabs.filter((id) => id !== targetId));
          setDrafts((prev) => {
            if (!(targetId in prev)) return prev;
            const copy = { ...prev };
            delete copy[targetId];
            return copy;
          });
        } else if (payload.action === 'create_environment' && payload.environment) {
          const created = payload.environment;
          markChange('Create environment via MCP');
          setEnvironments((prev) => (prev.some((e) => e.id === created.id) ? prev : [...prev, created]));
        } else if (payload.action === 'update_environment' && payload.environment) {
          const updated = payload.environment;
          markChange('Update environment via MCP');
          setEnvironments((prev) => prev.map((e) => (e.id === updated.id ? { ...e, ...updated } : e)));
          if (payload.setActive) setActiveEnvId(updated.id);
        } else if (payload.action === 'duplicate_environment' && payload.environment) {
          const duplicated = payload.environment;
          markChange('Duplicate environment via MCP');
          setEnvironments((prev) => (prev.some((e) => e.id === duplicated.id) ? prev : [...prev, duplicated]));
        } else if (payload.action === 'delete_environment' && payload.environmentId) {
          const targetId = payload.environmentId;
          markChange('Delete environment via MCP');
          setEnvironments((prev) => prev.filter((e) => e.id !== targetId));
          if (payload.nextActiveEnvId !== undefined) setActiveEnvId(payload.nextActiveEnvId);
        } else if (payload.action === 'create_test_case' && payload.testCase) {
          const created = payload.testCase;
          markChange('Create test case via MCP');
          setTestCases((prev) => (prev.some((tc) => tc.id === created.id) ? prev : [...prev, created]));
        } else if (payload.action === 'update_test_case' && payload.testCase) {
          const updated = payload.testCase;
          markChange('Update test case via MCP');
          setTestCases((prev) => prev.map((tc) => (tc.id === updated.id ? { ...tc, ...updated } : tc)));
        } else if (payload.action === 'delete_test_case' && payload.testCaseId) {
          const targetId = payload.testCaseId;
          markChange('Delete test case via MCP');
          setTestCases((prev) => prev.filter((tc) => tc.id !== targetId));
        } else if (
          payload.action === 'delete_environment_variable' &&
          payload.environmentId &&
          payload.key
        ) {
          const { environmentId, key } = payload;
          markChange('Delete environment variable via MCP');
          setEnvironments((prev) =>
            prev.map((env) =>
              env.id === environmentId
                ? { ...env, variables: env.variables.filter((v) => v.key.trim() !== key) }
                : env
            )
          );
        } else if (
          payload.action === 'set_environment_variable' &&
          payload.environmentId &&
          payload.key
        ) {
          const { environmentId, key, value = '', isSecret = false } = payload;
          markChange('Update environment variable via MCP');
          setEnvironments((prev) =>
            prev.map((env) => {
              if (env.id !== environmentId) return env;
              const idx = env.variables.findIndex((v) => v.key.trim() === key);
              const nextVars = [...env.variables];
              if (idx >= 0) {
                nextVars[idx] = { ...nextVars[idx], currentValue: value, enabled: true };
              } else {
                nextVars.push({
                  id: uid('var'),
                  key,
                  initialValue: '',
                  currentValue: value,
                  isSecret,
                  enabled: true,
                });
              }
              return { ...env, variables: nextVars };
            })
          );
        }
      }),
    ]).then((fns) => {
      if (active) unlisteners.push(...fns);
      else fns.forEach((fn) => fn());
    });

    return () => {
      active = false;
      unlisteners.forEach((fn) => fn());
    };
  }, []);
  useEffect(() => {
    if (!isTauri()) return;
    let current = true;
    invoke<LanStatus>('lan_status').then(status => {
      if (!current) return;
      setLanSharing(Boolean(status.hostAddress));
      setViewerAddress(status.viewerAddress);
    }).catch(() => {});
    return () => { current = false; };
  }, []);
  useEffect(() => {
    if (!viewerAddress) return;
    let active = true;
    let timer: number;
    const refresh = async () => {
      try {
        const next = await invoke<SharedSnapshot>('lan_read');
        if (active) setSharedSnapshot(next);
      } catch {
        if (active) setSharedSnapshot(undefined);
      } finally {
        if (active) timer = window.setTimeout(refresh, 5000);
      }
    };
    void refresh();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [viewerAddress]);
  const [envMenuOpen, setEnvMenuOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [notifBusyId, setNotifBusyId] = useState<string | null>(null);
  const [notifToast, setNotifToast] = useState<{ title: string; detail: string } | null>(null);
  const seenInvitationIds = useRef<Set<string>>(new Set());
  const invitationsInitialized = useRef(false);
  const [accountProfile, setAccountProfile] = useState<GoogleAccountProfile | null>(null);
  const [accountBusy, setAccountBusy] = useState(false);
  const [sharingMenuOpen, setSharingMenuOpen] = useState(false);
  const pushNotification = useCallback((item: Omit<AppNotification, 'id' | 'timestamp' | 'read'>) => {
    setNotifications(prev => [
      { ...item, id: uid('notif'), timestamp: Date.now(), read: false },
      ...prev,
    ].slice(0, 30));
    setNotifToast({ title: item.title, detail: item.email ? `${item.email} · ${item.detail}` : item.detail });
  }, []);
  const unreadNotifCount = pendingInvitations + notifications.filter(item => !item.read).length;

  useEffect(() => {
    if (!notifToast) return;
    const t = window.setTimeout(() => setNotifToast(null), 6000);
    return () => window.clearTimeout(t);
  }, [notifToast]);

  useEffect(() => {
    const pendingList = invitations.filter(inv => !inv.accepted);
    if (!invitationsInitialized.current) {
      if (invitations.length > 0) {
        invitationsInitialized.current = true;
        for (const inv of invitations) seenInvitationIds.current.add(inv.id);
        if (pendingList.length > 0) {
          setNotifToast({
            title: 'New Online Sharing invitation',
            detail: `${pendingList[0].sender} invited you to collaborate.`,
          });
        }
      }
      return;
    }
    const newlyArrived = pendingList.filter(inv => !seenInvitationIds.current.has(inv.id));
    for (const inv of invitations) seenInvitationIds.current.add(inv.id);
    if (newlyArrived.length > 0) {
      setNotifToast({
        title: 'New Online Sharing invitation',
        detail: `${newlyArrived[0].sender} invited you to collaborate.`,
      });
    }
  }, [invitations]);
  const [cookiesOpen, setCookiesOpen] = useState(false);
  const [cookies, setCookies] = useState<StoredCookie[]>(() => initial.cookies ?? []);
  const [autoCookies, setAutoCookies] = useState<boolean>(() => initial.autoCookies ?? true);
  const cookiesRef = useRef(cookies);
  const autoCookiesRef = useRef(autoCookies);
  useEffect(() => { cookiesRef.current = cookies; }, [cookies]);
  useEffect(() => { autoCookiesRef.current = autoCookies; }, [autoCookies]);

  useEffect(() => {
    if (!isTauri()) {
      setAccountProfile(getWebProfile());
      return;
    }
    let active = true;
    invoke<GoogleAccountProfile | null>('google_profile')
      .then((prof) => {
        if (active) setAccountProfile(prof);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [driveConnected, onlineOpen]);

  const [devToolsOpen, setDevToolsOpen] = useState(false);
  const [devToolsTab, setDevToolsTab] = useState<DevToolsTab>('console');
  const [devConsoleEntries, setDevConsoleEntries] = useState<DevConsoleEntry[]>([]);
  const [devNetworkEntries, setDevNetworkEntries] = useState<DevNetworkEntry[]>([]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [importCurlOpen, setImportCurlOpen] = useState(false);

  const appendConsoleLogs = useCallback((source: string, requestName: string | undefined, lines: string[]) => {
    if (!lines.length) return;
    const timestamp = new Date().toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const mapped: DevConsoleEntry[] = lines.map((raw) => {
      const lower = raw.toLowerCase();
      const level = lower.startsWith('[error]') || lower.startsWith('[fail]')
        ? 'error'
        : lower.startsWith('[warn]')
          ? 'warn'
          : 'log';
      return {
        id: uid('log'),
        timestamp,
        level,
        source,
        requestName,
        message: raw,
      };
    });
    setDevConsoleEntries((prev) => [...mapped.reverse(), ...prev].slice(0, 200));
  }, []);

  const splitContainerRef = useRef<HTMLDivElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const saveQueue = useRef(Promise.resolve());
  const saveTimerRef = useRef<number | undefined>(undefined);
  const hasPendingSaveRef = useRef(false);
  const suppressWebModeSyncRef = useRef(false);
  const suppressMirrorPushRef = useRef(false);
  const lastMirrorVersionRef = useRef(0);
  const lastSnapshot = useRef<StudioWorkspace>(initial);
  const pendingChanges = useRef<string[]>([]);
  const [results, setResults] = useState<(OperationResult & { id: string })[]>([]);
  const reportResult = useCallback((result: OperationResult) => {
    if (result.ok && !result.confirmation) return;
    setResults(previous => [...previous, { ...result, id: uid('result') }]);
  }, []);
  const markChange = useCallback((action: string) => { pendingChanges.current.push(action); }, []);
  const [desktopError, setDesktopError] = useState('');

  const enqueueSave = useCallback((snapshot: StudioWorkspace, changes: string[]) => {
    saveQueue.current = saveQueue.current.then(async () => {
      try {
        await saveDesktopWorkspace(snapshot);
        setDesktopError('');
        for (const action of changes) reportResult({ action, ok: true });
      } catch (error) {
        const detail = `Could not save workspace: ${String(error)}`;
        if (!changes.length) {
          setDesktopError(detail);
          return;
        }
        reportResult({
          action: changes.join(' · '), ok: false,
          detail: `${detail} Changes are still in this window.`,
          retry: () => enqueueSave(lastSnapshot.current, changes),
        });
      }
    });
  }, [pushNotification, reportResult]);

  const flushWorkspaceSave = useCallback(async () => {
    if (saveTimerRef.current !== undefined) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = undefined;
    }
    if (hasPendingSaveRef.current) {
      hasPendingSaveRef.current = false;
      const changes = pendingChanges.current.splice(0);
      enqueueSave(lastSnapshot.current, changes);
    }
    await saveQueue.current;
  }, [enqueueSave]);

  // Closing the window must not drop the last few seconds of edits (a save
  // waits 350 ms and then uploads): flush, with a cap so closing never hangs.
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void getCurrentWindow().onCloseRequested(async (event) => {
      // Unsaved request edits only live in memory: ask before throwing them away.
      const unsaved = unsavedDraftCount.current;
      if (unsaved > 0 && !closeConfirmed.current) {
        event.preventDefault();
        reportResult({
          action: 'Close PostDove',
          ok: false,
          detail: `${unsaved} request${unsaved === 1 ? ' has' : 's have'} unsaved changes. Closing now discards ${unsaved === 1 ? 'it' : 'them'}.`,
          confirmation: {
            title: 'Close without saving?',
            label: 'Close without saving',
            run: () => {
              closeConfirmed.current = true;
              void getCurrentWindow().close();
            },
          },
        });
        return;
      }
      await Promise.race([
        flushWorkspaceSave().catch(() => undefined),
        new Promise(resolve => window.setTimeout(resolve, 6000)),
      ]);
    }).then(stop => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [flushWorkspaceSave, reportResult]);
  const unsavedDraftCount = useRef(0);
  const closeConfirmed = useRef(false);
  useEffect(() => {
    unsavedDraftCount.current = Object.keys(drafts).length;
  }, [drafts]);

  // Clipping and redacting every history entry is costly: redo it only when history changes.
  const savedHistory = useMemo(() => serializeHistoryForWorkspace(history), [history]);
  const savedResponses = useMemo(() => serializeResponsesForWorkspace(responsesById, requests), [responsesById, requests]);
  const workspaceOpened = useRef(false);
  useEffect(() => {
    const state: StudioWorkspace = {
      folders,
      requests,
      environments,
      activeEnvId,
      history: savedHistory,
      responsesById: savedResponses,
      testScenarios,
      testCases,
      testRuns: testRuns.slice(0, 30),
      cookies,
      autoCookies,
      appearance,
      driveSession: initial.driveSession,
    };
    lastSnapshot.current = state;
    if (!workspaceOpened.current) {
      workspaceOpened.current = true;
      if (!isTauri()) return;
    }
    if (webMirror && suppressMirrorPushRef.current) {
      suppressMirrorPushRef.current = false;
      return;
    }
    hasPendingSaveRef.current = true;
    const timer = window.setTimeout(() => {
      saveTimerRef.current = undefined;
      hasPendingSaveRef.current = false;
      const changes = pendingChanges.current.splice(0);
      enqueueSave(state, changes);
    }, 350);
    saveTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (saveTimerRef.current === timer) {
        saveTimerRef.current = undefined;
      }
    };
  }, [folders, requests, environments, activeEnvId, history, responsesById, testScenarios, testCases, testRuns, cookies, autoCookies, appearance, initial.driveSession, enqueueSave]);

  useEffect(() => {
    if (!isTauri()) return;
    const timer = window.setTimeout(() => {
      const mergedRequests = requests.map((req) => drafts[req.id] ?? req);
      void invoke('mcp_sync_workspace', {
        snapshot: {
          folders,
          requests: mergedRequests,
          environments,
          activeEnvId,
          activeRequestId,
          testScenarios,
          testCases,
        },
      }).catch(() => {});
    }, 180);
    return () => window.clearTimeout(timer);
  }, [folders, requests, drafts, environments, activeEnvId, activeRequestId, testScenarios, testCases]);

  // Desktop -> Web Mode Mirror: push live workspace snapshot whenever Desktop state changes.
  useEffect(() => {
    if (!isTauri()) return;
    if (suppressWebModeSyncRef.current) {
      suppressWebModeSyncRef.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      const { driveSession: _session, ...clean } = lastSnapshot.current;
      void invoke('web_mode_sync_workspace', { workspace: clean }).catch(() => {});
    }, 150);
    return () => window.clearTimeout(timer);
  }, [folders, requests, environments, activeEnvId, history, responsesById, testScenarios, testCases, testRuns, cookies, autoCookies, appearance]);

  // Web Mode Mirror -> Desktop: apply live edits sent from mirrored browser tabs.
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void listen<{ version: number; workspace: StudioWorkspace }>('web-mode://workspace-updated', (ev) => {
      if (!active || !ev.payload?.workspace) return;
      const incoming = ev.payload.workspace;
      suppressWebModeSyncRef.current = true;
      setFolders(incoming.folders ?? []);
      setRequests(incoming.requests ?? []);
      setEnvironments(incoming.environments ?? []);
      setActiveEnvId(incoming.activeEnvId ?? '');
      setHistory(incoming.history ?? []);
      setResponsesById(hydrateResponsesById(incoming.responsesById, incoming.history ?? [], incoming.requests ?? []));
      if (incoming.testScenarios) setTestScenarios(incoming.testScenarios);
      if (incoming.testCases) setTestCases(incoming.testCases);
      if (incoming.testRuns) setTestRuns(incoming.testRuns);
      if (incoming.cookies) setCookies(incoming.cookies);
      if (typeof incoming.autoCookies === 'boolean') setAutoCookies(incoming.autoCookies);
      if (incoming.appearance || incoming.theme) {
        setAppearance(resolveAppearance(incoming.appearance, incoming.theme));
      }
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const logoutFromMirror = useStableCallback(onLogout);
  // Mirrored Browser <- Desktop: subscribe to SSE workspace updates from PostDove Desktop.
  useEffect(() => {
    if (!webMirror || isTauri()) return;
    let active = true;
    const unsubscribe = subscribeWebMirrorEvents((evt) => {
      if (!active) return;
      if (!evt.ready) {
        logoutFromMirror();
        return;
      }
      if (evt.version <= lastMirrorVersionRef.current || evt.version === getLastPushedMirrorVersion()) {
        return;
      }
      void fetchWebMirrorWorkspace()
        .then((res) => {
          if (!active) return;
          if (!res.ready || !res.workspace) {
            logoutFromMirror();
            return;
          }
          if (res.version <= lastMirrorVersionRef.current) return;
          lastMirrorVersionRef.current = res.version;
          const incoming = res.workspace;
          suppressMirrorPushRef.current = true;
          setFolders(incoming.folders ?? []);
          setRequests(incoming.requests ?? []);
          setEnvironments(incoming.environments ?? []);
          setActiveEnvId(incoming.activeEnvId ?? '');
          setHistory(incoming.history ?? []);
          setResponsesById(hydrateResponsesById(incoming.responsesById, incoming.history ?? [], incoming.requests ?? []));
          if (incoming.testScenarios) setTestScenarios(incoming.testScenarios);
          if (incoming.testCases) setTestCases(incoming.testCases);
          if (incoming.testRuns) setTestRuns(incoming.testRuns);
          if (incoming.cookies) setCookies(incoming.cookies);
          if (typeof incoming.autoCookies === 'boolean') setAutoCookies(incoming.autoCookies);
          if (incoming.appearance || incoming.theme) {
            setAppearance(resolveAppearance(incoming.appearance, incoming.theme));
          }
        })
        .catch(() => {});
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [webMirror, logoutFromMirror]);

  const draftsForSync = useRef(drafts);
  useEffect(() => { draftsForSync.current = drafts; }, [drafts]);
  const invitationsRef = useRef(invitations);
  useEffect(() => { invitationsRef.current = invitations; }, [invitations]);
  const openConflictAlertRef = useRef<(opts: {
    action: string;
    email: string;
    userAction: string;
    targetName?: string;
    updatedAt?: number;
    onOverwrite?: () => void;
    onLoadLatest?: () => void;
  }) => void>(() => {});
  const saveOnlineRequestRef = useRef<(
    targetId: string,
    draft: ApiRequest,
    expected: SharedSnapshot['requests'][number],
    force: boolean,
  ) => void>(() => {});
  const outgoingPairingCount = pairings.length;
  useEffect(() => {
    if (!driveConnected || !outgoingPairingCount) return;
    let active = true;
    let timer: number;
    async function sync() {
      try {
        if (document.hidden) return;
        const edits = isTauri()
          ? await invoke<OutgoingEditItem[]>('drive_outgoing_edits')
          : (await webOutgoingEdits()) as OutgoingEditItem[];
        if (!active || !edits.length) return;
        const latest = new Map<string, OutgoingEditItem>();
        for (const edit of edits) {
          const previous = latest.get(edit.request.id);
          if (!previous || previous.revision < edit.revision) latest.set(edit.request.id, edit);
        }
        // Alert if another user modified a shared request while Owner has unsaved draft changes
        for (const req of lastSnapshot.current.requests) {
          const edit = latest.get(req.id);
          if (!edit || req.folderId !== edit.request.folderId) continue;
          if ((req.appliedOnlineRevision ?? '') >= edit.revision) continue;
          if (edit.clientId === onlineClientId.current) continue;
          const activeDraft = draftsForSync.current[req.id];
          if (!activeDraft) continue;
          const conflictKey = `owner:${req.id}:${edit.revision}`;
          if (alertedConflictKeys.current.has(conflictKey)) continue;
          alertedConflictKeys.current.add(conflictKey);
          openConflictAlertRef.current({
            action: `Update "${activeDraft.name}" on shared collection`,
            email: edit.email ?? edit.pairingEmail ?? 'Collaborator',
            userAction: edit.action ?? `Edited ${edit.request.method} "${edit.request.name}"`,
            targetName: activeDraft.name,
            updatedAt: edit.updatedAt,
            onOverwrite: () => {
              const latestDraft = draftsForSync.current[req.id] ?? activeDraft;
              const stamped: ApiRequest = {
                ...latestDraft,
                appliedOnlineRevision: edit.revision,
                updatedAt: new Date().toISOString(),
              };
              markChange('Save request');
              setRequests(prev => prev.map(r => (r.id === req.id ? stamped : r)));
              setDrafts(prev => {
                const next = { ...prev };
                delete next[req.id];
                return next;
              });
              void pushLocalRequestToDrive(stamped, edit.revision, true);
            },
            onLoadLatest: () => {
              setDrafts(prev => {
                const next = { ...prev };
                delete next[req.id];
                return next;
              });
              setRequests(prev => prev.map(r => (r.id === req.id ? applyOutgoingEditToRequest(r, edit) : r)));
            },
          });
        }
        setRequests(current => {
          let changed = false;
          const syncedNotices: Array<{ email: string; detail: string; requestId: string }> = [];
          const next = current.map(request => {
            const edit = latest.get(request.id);
            if (!edit || request.folderId !== edit.request.folderId || draftsForSync.current[request.id]
                || (request.appliedOnlineRevision ?? '') >= edit.revision) return request;
            changed = true;
            if (edit.clientId !== onlineClientId.current) {
              syncedNotices.push({
                email: edit.email ?? edit.pairingEmail ?? 'Collaborator',
                detail: edit.action ?? `Edited ${edit.request.method} "${edit.request.name}"`,
                requestId: request.id,
              });
            }
            return applyOutgoingEditToRequest(request, edit);
          });
          for (const notice of syncedNotices) {
            pushNotification({
              kind: 'sync',
              title: 'Shared request updated',
              email: notice.email,
              detail: notice.detail,
              requestId: notice.requestId,
            });
          }
          return changed ? next : current;
        });
      } catch {
        // The next poll retries a temporary Drive error.
      } finally {
        if (active) timer = window.setTimeout(sync, 12_000);
      }
    }
    void sync();
    return () => { active = false; window.clearTimeout(timer); };
  }, [driveConnected, outgoingPairingCount]);

  const importCollection = async () => {
    try {
      const imported = await importDesktopCollection();
      if (!imported) return;
      markChange("Import Postman collection");
      setFolders(previous => [...previous, ...imported.folders]);
      setRequests(previous => [...previous, ...imported.requests]);
      setEnvironments(previous => [...previous, ...imported.environments]);
      const first = imported.requests[0];
      if (first) {
        setActiveRequestId(first.id);
        setOpenTabIds(previous => [...previous, first.id]);
      }
      setActiveScreen('workbench');
    } catch (error) {
      reportResult({ action: 'Import Postman collection', ok: false, detail: String(error) });
    }
  };
  const exportCollection = async (id: string) => {
    try {
      const file = await exportDesktopCollection(id, folders, requests);
      if (file) reportResult({ action: 'Export Postman collection', ok: true, detail: file });
    } catch (error) {
      reportResult({ action: 'Export Postman collection', ok: false, detail: String(error) });
    }
  };

  // Responsive viewport listener (<1024px collapses sidebar and stacks panes)
  useEffect(() => {
    const handleResize = () => {
      const compact = window.innerWidth < 1024;
      setIsCompactViewport(compact);
      if (!compact) setMobileDrawerOpen(false);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const activeEnv = useMemo(
    () => environments.find((e) => e.id === activeEnvId) || environments[0],
    [environments, activeEnvId]
  );

  const onlineRequests = useMemo(() => {
    const entries = new Map<string, ApiRequest>();
    for (const source of onlineSnapshot?.requests ?? []) {
      const method = source.method.toUpperCase() as HttpMethod;
      if (!Object.hasOwn(METHOD_STYLES, method)) continue;
      const config = onlineRequestConfig(source);
      entries.set(source.id, {
        id: source.id, folderId: source.folderId, name: source.name, method,
        url: source.onlineConfig?.params ? buildUrlWithParams(source.url, config.params) : source.url,
        ...config, updatedAt: '',
      });
    }
    return entries;
  }, [onlineSnapshot]);
  const onlineEditBase = useRef(new Map<string, SharedSnapshot['requests'][number]>());
  const onlineSaveInFlight = useRef(new Set<string>());

  const requestsById = useMemo(() => new Map(requests.map((request) => [request.id, request])), [requests]);

  const activeRequest = useMemo(() => {
    if (!activeRequestId) return null;
    if (drafts[activeRequestId]) return drafts[activeRequestId];
    return requestsById.get(activeRequestId) ?? onlineRequests.get(activeRequestId) ?? null;
  }, [activeRequestId, drafts, requestsById, onlineRequests]);

  // Same Set while the list of edited requests is unchanged, so typing in one
  // request does not redraw the whole sidebar.
  const dirtyKey = JSON.stringify(Object.keys(drafts));
  const dirtyRequestIds = useMemo(() => new Set<string>(JSON.parse(dirtyKey)), [dirtyKey]);
  const folderById = useMemo(() => new Map(folders.map(folder => [folder.id, folder])), [folders]);

  function collectionRoot(id: string) {
    return folderAncestors(id, folderById)[0]?.id ?? id;
  }

  const activeRequestRootId = activeRequest ? collectionRoot(activeRequest.folderId) : '';
  const workbenchScenarios = useMemo(
    () =>
      testScenarios.filter(
        (s) =>
          s.enabled &&
          (!activeRequest ||
            s.folderId === activeRequestRootId ||
            s.folderId === activeRequest.folderId ||
            s.folderId === 'global')
      ),
    [testScenarios, activeRequest, activeRequestRootId]
  );
  const activeScenario = useMemo(
    () => workbenchScenarios.find((s) => s.id === activeScenarioId),
    [workbenchScenarios, activeScenarioId]
  );
  const scenarioActiveEnv = useMemo(
    () => mergeScenarioEnvironment(activeEnv, activeScenario),
    [activeEnv, activeScenario]
  );

  const displayedEnv = activeScreen === 'workbench' && activeRequest
    ? environmentForRequest(
        applyScenarioToRequest(activeRequest, activeScenario),
        mergeScenarioEnvironment(activeEnv, activeScenario)
      )
    : activeEnv;
  // The header and status bar name the environment the user picked; a collection
  // profile that layers variables on top is shown next to it, never instead of it.
  const activeProfileName = activeScreen === 'workbench' ? activeRequest?.collectionProfile : undefined;
  const envLabelTitle = activeProfileName
    ? `Environment: ${activeEnv?.name ?? 'none'} · Collection profile: ${activeProfileName}`
    : `Environment: ${activeEnv?.name ?? 'none'}`;

  const activeFolder = useMemo(
    () => folders.find((f) => f.id === activeRequest?.folderId) ?? onlineSnapshot?.folders.find(f => f.id === activeRequest?.folderId) ?? null,
    [folders, activeRequest, onlineSnapshot]
  );

  function profilesForCollection(root: string): CollectionVariableProfiles {
    return folders.find(folder => folder.id === root)?.collectionProfiles ?? localProfiles();
  }

  function saveCollectionProfiles(root: string, profiles: CollectionVariableProfiles, action = 'Save collection variables') {
    markChange(action);
    const updateRequest = (request: ApiRequest): ApiRequest => collectionRoot(request.folderId) === root
      ? { ...request, ...requestProfile(profiles) } : request;
    setRequests(current => current.map(updateRequest));
    setDrafts(current => Object.fromEntries(Object.entries(current).map(([id, request]) => [id, updateRequest(request)])));
    setFolders(current => current.map(folder => folder.id === root ? { ...folder, collectionProfiles: profiles } : folder));
  }

  function resolveVariableTarget(name: string) {
    if (!activeRequest) {
      const envVar = enabledVariable(activeEnv?.variables, name);
      return {
        variable: envVar,
        scope: envVar ? ('Environment' as const) : ('Undefined' as const),
        scopeLabel: envVar ? (activeEnv?.name || 'Environment') : 'Undefined',
        editTarget: undefined as undefined | { source: string; variable?: EnvironmentVariable; scope: { environment: string } | { folder: string } },
      };
    }
    const resolved = environmentForRequest(activeRequest, activeEnv);
    const selectedEnv = environments.find(environment => environment.id === resolved?.id);
    const environmentVariable = enabledVariable(selectedEnv?.variables, name);
    const collectionVariable = enabledVariable(activeRequest.desktopVariables, name);
    const winningVariable = enabledVariable(resolved?.variables, name);
    if (selectedEnv && (
      (environmentVariable && winningVariable === environmentVariable)
      || (!winningVariable && !activeRequest.collectionProfile && activeRequest.desktopVariables === undefined)
    )) {
      return {
        variable: environmentVariable,
        scope: environmentVariable ? ('Environment' as const) : ('Undefined' as const),
        scopeLabel: environmentVariable ? selectedEnv.name : 'Undefined',
        editTarget: { source: selectedEnv.name, variable: environmentVariable, scope: { environment: selectedEnv.id } as const },
      };
    }
    const root = collectionRoot(activeRequest.folderId);
    const activeCollectionVar = collectionVariable ?? winningVariable;
    return {
      variable: activeCollectionVar,
      scope: activeCollectionVar ? ('Collection' as const) : ('Undefined' as const),
      scopeLabel: activeCollectionVar ? 'Collection' : 'Undefined',
      editTarget: {
        source: `${folders.find(folder => folder.id === root)?.name ?? 'Collection'} · ${profilesForCollection(root).active}`,
        variable: collectionVariable,
        scope: { folder: root } as const,
      },
    };
  }

  function editVariable(name: string) {
    const resolved = resolveVariableTarget(name);
    if (!resolved.editTarget) return;
    setVariableEdit({
      name,
      source: resolved.editTarget.source,
      variable: resolved.editTarget.variable,
      scope: resolved.editTarget.scope,
    });
  }

  function saveVariable(value: string) {
    if (!variableEdit) return;
    const { name, variable, scope } = variableEdit;
    const created: EnvironmentVariable = {
      id: uid('var'), key: name, initialValue: value, currentValue: value,
      enabled: true, isSecret: /token|secret|password/i.test(name),
    };
    const update = (variables: EnvironmentVariable[], collection: boolean) => {
      const target = enabledVariable(variables, name);
      if (!target) return [...variables, { ...created, isSecret: variable?.isSecret ?? created.isSecret }];
      return variables.map(item => item.id === target.id
        ? { ...item, currentValue: value, ...(collection ? { initialValue: value } : {}) }
        : item);
    };
    if ('environment' in scope) {
      markChange('Save environment variable');
      setEnvironments(current => current.map(environment => environment.id === scope.environment
        ? { ...environment, variables: update(environment.variables, false) } : environment));
    } else {
      const profiles = profilesForCollection(scope.folder);
      saveCollectionProfiles(scope.folder, { ...profiles, [profiles.active]: update(profiles[profiles.active], true) }, 'Save collection variable');
    }
    setVariableEdit(undefined);
  }

  const variableActions = {
    lookup: (name: string) => enabledVariable(displayedEnv?.variables, name),
    inspect: (name: string) => {
      const info = resolveVariableTarget(name);
      return {
        variable: info.variable,
        scope: info.scope,
        scopeLabel: info.scopeLabel,
      };
    },
    edit: editVariable,
  };

  const resolvedPreview = useMemo(() => {
    if (!activeRequest) return null;
    const vars = extractTemplateVariables(activeRequest.url);
    if (vars.length === 0) return null;
    return resolveRequestPayload(
      applyScenarioToRequest(activeRequest, activeScenario),
      mergeScenarioEnvironment(activeEnv, activeScenario),
    ).url;
  }, [activeRequest, activeEnv, activeScenario]);

  const handleSelectRequest = useCallback((id: string) => {
    setActiveRequestId(id);
    setOpenTabIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
  }, []);

  const handleCloseTab = useCallback(
    (id: string, e?: React.MouseEvent, discardConfirmed = false) => {
      if (e) e.stopPropagation();
      // Closing a shared (online) request's tab discards its unsaved edits: confirm first.
      if (!discardConfirmed && drafts[id] && onlineEditBase.current.has(id) && !onlineSaveInFlight.current.has(id)) {
        reportResult({
          action: 'Close tab',
          ok: false,
          detail: `“${drafts[id].name}” has unsaved changes to a shared request. Closing the tab discards them.`,
          confirmation: {
            title: 'Discard unsaved changes?',
            label: 'Discard and close',
            run: () => handleCloseTabRef.current(id, undefined, true),
          },
        });
        return;
      }
      if (onlineEditBase.current.has(id) && !onlineSaveInFlight.current.has(id)) {
        onlineEditBase.current.delete(id);
        setDrafts(current => {
          const next = { ...current };
          delete next[id];
          return next;
        });
      }
      setOpenTabIds((prev) => {
        const next = prev.filter((t) => t !== id);
        if (activeRequestId === id) {
          const closedIdx = prev.indexOf(id);
          const fallback = next[Math.min(closedIdx, next.length - 1)] || null;
          setActiveRequestId(fallback);
        }
        return next;
      });
    },
    [activeRequestId, drafts, reportResult]
  );
  const handleCloseTabRef = useRef(handleCloseTab);
  handleCloseTabRef.current = handleCloseTab;

  const handleDraftChange = useCallback((updated: ApiRequest) => {
    const source = onlineSnapshot?.requests.find(request => request.id === updated.id);
    if (source && !onlineEditBase.current.has(updated.id)) onlineEditBase.current.set(updated.id, source);
    setDrafts((prev) => ({ ...prev, [updated.id]: updated }));
  }, [onlineSnapshot]);

  const openConflictAlert = useCallback((opts: {
    action: string;
    email: string;
    userAction: string;
    targetName?: string;
    updatedAt?: number;
    onOverwrite?: () => void;
    onLoadLatest?: () => void;
  }) => {
    pushNotification({
      kind: 'conflict',
      title: 'Conflict from another computer',
      email: opts.email,
      detail: opts.userAction,
    });
    reportResult({
      action: opts.action,
      ok: false,
      detail: opts.onOverwrite
        ? `Another user updated this shared item from another computer. If you continue, your changes will automatically rewrite the updates made by ${opts.email}.`
        : `Another user modified or removed this shared item from another computer.`,
      conflict: {
        userEmail: opts.email,
        userAction: opts.userAction,
        targetName: opts.targetName,
        updatedAt: opts.updatedAt,
      },
      secondaryAction: opts.onLoadLatest
        ? { label: 'Load Their Changes', run: opts.onLoadLatest }
        : undefined,
      confirmation: opts.onOverwrite
        ? {
            title: 'Updated from another computer',
            label: 'Continue & Overwrite',
            run: opts.onOverwrite,
          }
        : undefined,
    });
  }, [pushNotification, reportResult]);
  openConflictAlertRef.current = openConflictAlert;

  const pushLocalRequestToDrive = useCallback(async (
    reqToPush: ApiRequest,
    expectedRevision: string | undefined,
    forceOverwrite: boolean,
  ) => {
    if (!driveConnected || !pairings.some(p => p.folderIds.includes(reqToPush.folderId))) return;
    if (onlineSaveInFlight.current.has(reqToPush.id)) return;
    onlineSaveInFlight.current.add(reqToPush.id);
    try {
      const pushPayload = {
        request: reqToPush as unknown as Record<string, unknown>,
        expectedRevision: expectedRevision ?? null,
        actionSummary: buildEditActionLabel(reqToPush),
        clientId: onlineClientId.current,
        force: forceOverwrite,
      };
      const result = isTauri()
        ? await invoke<{ pushed?: number; revision?: string | null }>('drive_push_request', pushPayload)
        : await webPushLocalRequest(pushPayload);
      if (result.pushed && result.revision) {
        setRequests(prev => prev.map(item =>
          item.id === reqToPush.id
            ? { ...item, appliedOnlineRevision: result.revision ?? item.appliedOnlineRevision }
            : item,
        ));
      }
      if (forceOverwrite && result.pushed) {
        reportResult({
          action: `Overwrite "${reqToPush.name}" on Google Drive`,
          ok: true,
          detail: 'Your changes have rewritten the shared request on Google Drive.',
        });
      }
    } catch (error) {
      const conflict = parseOnlineConflict(error);
      if (conflict) {
        openConflictAlert({
          action: `Sync "${reqToPush.name}" to shared collection`,
          email: conflict.email,
          userAction: conflict.action,
          targetName: conflict.requestName ?? reqToPush.name,
          updatedAt: conflict.updatedAt,
          onOverwrite: conflict.canOverwrite
            ? () => void pushLocalRequestToDrive(reqToPush, expectedRevision, true)
            : undefined,
          onLoadLatest: () => {
            const loader = isTauri()
              ? invoke<OutgoingEditItem[]>('drive_outgoing_edits')
              : webOutgoingEdits() as Promise<OutgoingEditItem[]>;
            void loader.then(edits => {
              const latest = edits.find(e => e.request.id === reqToPush.id);
              if (!latest) return;
              setDrafts(prev => {
                const next = { ...prev };
                delete next[reqToPush.id];
                return next;
              });
              setRequests(prev => prev.map(r => (r.id === reqToPush.id ? applyOutgoingEditToRequest(r, latest) : r)));
            }).catch(() => {});
          },
        });
        return;
      }
      reportResult({ action: 'Sync shared collection', ok: false, detail: String(error) });
    } finally {
      onlineSaveInFlight.current.delete(reqToPush.id);
    }
  }, [driveConnected, openConflictAlert, pairings, reportResult]);

  const saveOnlineRequest = useCallback((
    targetId: string,
    draft: ApiRequest,
    expected: SharedSnapshot['requests'][number],
    forceOverwrite: boolean,
  ) => {
    const invitation = invitations.find(item => item.accepted && targetId.startsWith(`${item.id}/`));
    const action = 'Save online request';
    if (!invitation) {
      reportResult({ action, ok: false, detail: 'Open the request from an accepted online invitation to save it to Drive.' });
      return;
    }
    const base = onlineRequestConfig({ ...expected, id: targetId });
    const config: OnlineRequestConfig = {};
    for (const field of ['headers', 'params', 'auth', 'bodyMode', 'bodyContent', 'formBody', 'assertions'] as const) {
      if (JSON.stringify(draft[field]) !== JSON.stringify(base[field])) {
        Object.assign(config, { [field]: draft[field] });
      }
    }
    const runSave = (force: boolean) => {
      if (onlineSaveInFlight.current.has(targetId)) return;
      onlineSaveInFlight.current.add(targetId);
      const saveArgs = {
        link: invitation.link,
        requestId: targetId.slice(invitation.id.length + 1),
        expected,
        draft: {
          name: draft.name,
          method: draft.method,
          url: draft.url,
          onlineConfig: config,
          headers: draft.headers.map(({ key }) => ({ key, enabled: true })),
          params: draft.params.map(({ key }) => ({ key, enabled: true })),
        },
        clientId: onlineClientId.current,
        actionSummary: buildEditActionLabel(draft, expected),
        force,
      };
      const saver = isTauri()
        ? invoke<SharedSnapshot>('drive_save_request', saveArgs)
        : webSaveSharedRequest(saveArgs);
      void saver.then(snapshot => {
        setInvitationSnapshots(current => current[invitation.id]
          ? { ...current, [invitation.id]: { status: 'ready', snapshot } }
          : current);
        onlineEditBase.current.delete(targetId);
        const saved = snapshot.requests.find(item => `${invitation.id}/${item.id}` === targetId);
        setDrafts(current => {
          if (current[targetId] !== draft) {
            if (saved && current[targetId]) onlineEditBase.current.set(targetId, saved);
            return current;
          }
          const next = { ...current };
          delete next[targetId];
          return next;
        });
        reportResult({
          action,
          ok: true,
          detail: force
            ? 'Overwrote remote changes and updated the shared request on Google Drive.'
            : 'Updated the shared request on Google Drive.',
        });
      }).catch(error => {
        const conflict = parseOnlineConflict(error);
        if (conflict) {
          openConflictAlert({
            action: `Save "${draft.name}" to Google Drive`,
            email: conflict.email,
            userAction: conflict.action,
            targetName: conflict.requestName ?? draft.name,
            updatedAt: conflict.updatedAt,
            onOverwrite: conflict.canOverwrite
              ? () => runSave(true)
              : undefined,
            onLoadLatest: conflict.latestSnapshot
              ? () => {
                  const latestSnapshot = conflict.latestSnapshot!;
                  setInvitationSnapshots(current => ({
                    ...current,
                    [invitation.id]: { status: 'ready', snapshot: latestSnapshot },
                  }));
                  onlineEditBase.current.delete(targetId);
                  setDrafts(current => {
                    const next = { ...current };
                    delete next[targetId];
                    return next;
                  });
                }
              : undefined,
          });
          return;
        }
        reportResult({ action, ok: false, detail: String(error) });
      }).finally(() => {
        onlineSaveInFlight.current.delete(targetId);
      });
    };

    if (!forceOverwrite && Object.keys(config).length) {
      reportResult({
        action,
        ok: false,
        detail: 'Anyone with access to this shared collection can read the changed request values, including any credentials you entered.',
        confirmation: { label: 'Save to Google Drive', run: () => runSave(false) },
      });
    } else {
      runSave(forceOverwrite);
    }
  }, [invitations, openConflictAlert, reportResult]);
  saveOnlineRequestRef.current = saveOnlineRequest;

  const handleSaveRequest = useCallback(() => {
    if (!activeRequestId) return;
    const draft = drafts[activeRequestId];
    if (!draft) return;
    const expected = onlineEditBase.current.get(activeRequestId);
    if (expected) {
      saveOnlineRequest(activeRequestId, draft, expected, false);
      return;
    }
    markChange("Save request");
    const stamped = { ...draft, updatedAt: new Date().toISOString() };
    setRequests((prev) => prev.map((r) => (r.id === activeRequestId ? stamped : r)));
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[activeRequestId];
      return next;
    });
    if (driveConnected && pairings.some(p => p.folderIds.includes(stamped.folderId))) {
      void pushLocalRequestToDrive(stamped, stamped.appliedOnlineRevision, false);
    }
  }, [activeRequestId, drafts, driveConnected, markChange, pairings, pushLocalRequestToDrive, saveOnlineRequest]);

  const handleCreateRequest = useCallback(
    (folderId: string) => {
      const selectedFolder = folderId || folders[0]?.id || uid('col');
      if (!folders.length) {
        setFolders(current => [...current, { id: selectedFolder, name: 'My Collection', description: '', collectionProfiles: localProfiles() }]);
      }
      const profiles = profilesForCollection(collectionRoot(selectedFolder));
      const newReq: ApiRequest = {
        ...requestProfile(profiles),
        id: uid('req'),
        folderId: selectedFolder,
        name: 'Untitled Request',
        method: 'GET',
        url: '',
        params: [],
        headers: [
          {
            id: uid('hdr'),
            key: 'Accept',
            value: 'application/json',
            description: '',
            enabled: true,
          },
        ],
        auth: {
          type: 'none',
          bearerToken: '',
          apiKeyName: 'X-API-Key',
          apiKeyValue: '',
          apiKeyIn: 'header',
          basicUsername: '',
          basicPassword: '',
        },
        bodyMode: 'none',
        bodyContent: '{\n  \n}',
        formBody: [],
        preRequestScript: DEFAULT_PRE_REQUEST_SCRIPT,
        postRequestScript: DEFAULT_POST_REQUEST_SCRIPT,
        assertions: [
          {
            id: uid('asr'),
            enabled: true,
            source: 'status',
            property: '',
            operator: 'equals',
            expected: '200',
          },
        ],
        updatedAt: new Date().toISOString(),
      };
      markChange("Create request");
      setRequests((prev) => [...prev, newReq]);
      setOpenTabIds((prev) => [...prev, newReq.id]);
      setActiveRequestId(newReq.id);
      setActiveScreen('workbench');
    },
    [folders, markChange]
  );

  function openOnlineRequest(sourceId: string) {
    if (!onlineRequests.has(sourceId)) {
      reportResult({ action: 'Open shared request', ok: false, detail: 'This HTTP method is not supported in Workbench.' });
      return;
    }
    handleSelectRequest(sourceId);
  }

  const handleRenameRequest = useCallback(
    (id: string, name: string): boolean => {
      const trimmed = name.trim();
      if (!trimmed) return false;
      const target = requestsById.get(id);
      if (!target) return false;
      if (target.name === trimmed) return true;
      const now = new Date().toISOString();
      markChange("Rename request");
      setRequests((prev) =>
        prev.map((r) => (r.id === id ? { ...r, name: trimmed, updatedAt: now } : r))
      );
      setDrafts((prev) => {
        if (!prev[id]) return prev;
        return { ...prev, [id]: { ...prev[id], name: trimmed, updatedAt: now } };
      });
      return true;
    },
    [requestsById, markChange]
  );

  const handleDuplicateRequest = useCallback(
    (id: string) => {
      const source = drafts[id] || requestsById.get(id);
      if (!source) return;
      const copy: ApiRequest = {
        ...JSON.parse(JSON.stringify(source)),
        id: uid('req'),
        onlineCopyOf: undefined,
        appliedOnlineRevision: undefined,
        name: `${source.name} (Copy)`,
        updatedAt: new Date().toISOString(),
      };
      markChange("Duplicate request");
      setRequests((prev) => [...prev, copy]);
      setOpenTabIds((prev) => [...prev, copy.id]);
      setActiveRequestId(copy.id);
    },
    [drafts, requests, markChange]
  );

  const handleDeleteRequest = useCallback(
    (id: string) => {
      const request = requests.find(request => request.id === id);
      if (!request) return;
      reportResult({
        action: request.name,
        ok: false,
        detail: 'This will remove the request from its collection.',
        confirmation: {
          title: 'Delete request?',
          label: 'Delete request',
          run: () => {
            markChange('Delete request');
            setRequests(previous => previous.filter(request => request.id !== id));
            setDrafts(previous => {
              const next = { ...previous };
              delete next[id];
              return next;
            });
            handleCloseTab(id);
          },
        },
      });
    },
    [handleCloseTab, requests, markChange, reportResult]
  );

  function handleCreateFolder(name: string, parent?: string) {
    const action = parent ? 'Create folder' : 'Create collection';
    if (parent) {
      const detail = !folderById.has(parent) ? 'The parent folder no longer exists.'
        : name.includes('/') ? "Folder names cannot contain '/'."
        : folders.some(folder => folder.desktopParent === parent && folder.name === name) ? 'This folder already has a subfolder with that name.'
        : folderAncestors(parent, folderById).length >= MAX_FOLDER_DEPTH ? 'The maximum folder depth is 32.'
        : undefined;
      if (detail) {
        reportResult({ action, ok: false, detail });
        return false;
      }
    }
    markChange(action);
    setFolders((prev) => [
      ...prev,
      parent
        ? { id: uid('folder'), name, description: '', desktopParent: parent }
        : { id: uid('col'), name, description: 'Custom API collection', collectionProfiles: localProfiles() },
    ]);
    return true;
  }

  function handleRenameFolder(id: string, name: string) {
    const trimmed = name.trim();
    const target = folderById.get(id);
    const action = target?.desktopParent ? 'Rename folder' : 'Rename collection';
    if (!target) {
      reportResult({ action, ok: false, detail: 'This collection or folder no longer exists.' });
      return false;
    }
    if (!trimmed) {
      reportResult({ action, ok: false, detail: 'Name cannot be empty.' });
      return false;
    }
    if (target.desktopParent) {
      const detail = trimmed.includes('/') ? "Folder names cannot contain '/'."
        : folders.some(folder => folder.id !== id && folder.desktopParent === target.desktopParent && folder.name === trimmed)
          ? 'This folder already has a subfolder with that name.'
          : undefined;
      if (detail) {
        reportResult({ action, ok: false, detail });
        return false;
      }
    }
    if (target.name === trimmed) return true;
    markChange(action);
    setFolders((prev) => prev.map((folder) => (folder.id === id ? { ...folder, name: trimmed } : folder)));
    return true;
  }

  function handleDuplicateFolder(folderId: string) {
    const target = folderById.get(folderId);
    const action = target?.desktopParent ? 'Duplicate folder' : 'Duplicate collection';
    if (!target) {
      reportResult({ action, ok: false, detail: 'This collection or folder no longer exists.' });
      return;
    }
    const result = duplicateFolderTree({
      folders,
      requests,
      scenarios: testScenarios,
      sourceFolderId: folderId,
      makeFolderId: () => uid('col'),
      makeRequestId: () => uid('req'),
      makeScenarioId: () => uid('scn'),
    });
    if (!result.rootFolder) return;
    markChange(action);
    setFolders((prev) => [...prev, ...result.folders]);
    if (result.requests.length > 0) {
      setRequests((prev) => [...prev, ...result.requests]);
    }
    if (result.scenarios.length > 0) {
      setTestScenarios((prev) => [...prev, ...result.scenarios]);
    }
    reportResult({
      action,
      ok: true,
      detail: `Created “${result.rootFolder.name}” (${result.folders.length} folder${result.folders.length === 1 ? '' : 's'}, ${result.requests.length} request${result.requests.length === 1 ? '' : 's'}).`,
    });
  }

  function handleReorderFolder(sourceId: string, targetId: string | null, position: FolderDropPosition) {
    const source = folderById.get(sourceId);
    const target = targetId ? folderById.get(targetId) : undefined;
    if (!source || (targetId && !target) || sourceId === targetId) return;
    const parent = position === 'inside' ? target?.id : target?.desktopParent;
    const subtree = folderSubtree(sourceId, folderById);
    if (targetId && subtree.has(targetId)) return;

    if (parent !== source.desktopParent) {
      if ([...subtree].some(id => lockedFolderIds.has(id))) {
        reportResult({ action: 'Move folder', ok: false, detail: 'Disconnect online pairings before moving this folder.' });
        return;
      }
      const depth = parent ? folderAncestors(parent, folderById).length + 1 : 0;
      const sourceDepth = folderAncestors(sourceId, folderById).length;
      const subtreeDepth = Math.max(...[...subtree].map(id => folderAncestors(id, folderById).length - sourceDepth));
      if (depth + subtreeDepth > MAX_FOLDER_DEPTH || (parent && (source.name.includes('/') ||
        folders.some(folder => folder.desktopParent === parent && folder.name === source.name)))) {
        reportResult({ action: 'Move folder', ok: false, detail: 'Check the folder name, destination depth, and duplicate subfolder names.' });
        return;
      }
    }

    const moved = { ...source, desktopParent: parent };
    if (!parent && source.desktopParent && !moved.collectionProfiles) {
      moved.collectionProfiles = profilesForCollection(collectionRoot(sourceId));
    }
    const next = folders.filter(folder => folder.id !== sourceId);
    const index = target && position !== 'inside'
      ? next.findIndex(folder => folder.id === target.id) + (position === 'after' ? 1 : 0)
      : next.length;
    next.splice(index, 0, moved);
    if (parent === source.desktopParent && next.every((folder, index) => folder.id === folders[index]?.id)) return;
    const newRoot = parent ? collectionRoot(parent) : sourceId;
    if (newRoot !== collectionRoot(sourceId)) {
      const profile = requestProfile(parent ? profilesForCollection(newRoot) : moved.collectionProfiles ?? localProfiles());
      const update = (request: ApiRequest) => subtree.has(request.folderId) ? { ...request, ...profile } : request;
      setRequests(current => current.map(update));
      setDrafts(current => Object.fromEntries(Object.entries(current).map(([id, request]) => [id, update(request)])));
    }
    markChange('Move folder');
    setFolders(next);
  }

  function handleDeleteFolder(folderId: string) {
    const folder = folderById.get(folderId);
    if (!folder) return;
    const subtree = folderSubtree(folderId, folderById);
    if ([...subtree].some(id => lockedFolderIds.has(id) ||
      (folderById.get(id)?.lanShared && (!pairingsLoaded || pairingError)))) {
      reportResult({ action: 'Delete folder', ok: false, detail: 'Disconnect online pairings before deleting this folder and its contents.' });
      return;
    }

    const action = folder.desktopParent ? 'Delete folder' : 'Delete collection';
    reportResult({
      action,
      ok: false,
      detail: `Delete “${folder.name}” and all its subfolders, requests and TestRail scenarios?`,
      confirmation: {
        title: `${action}?`,
        label: action,
        run: () => {
          const removedRequests = new Set([...requests, ...Object.values(drafts)]
            .filter(request => subtree.has(request.folderId)).map(request => request.id));
          const remainingTabs = openTabIds.filter(id => !removedRequests.has(id));
          markChange(action);
          setFolders(current => current.filter(item => !subtree.has(item.id)));
          setRequests(current => current.filter(request => !subtree.has(request.folderId)));
          setDrafts(current => Object.fromEntries(Object.entries(current).filter(([, request]) => !subtree.has(request.folderId))));
          // TestRail scenarios and cases belong to the deleted sections too.
          setTestScenarios(current => current.filter(scenario => !subtree.has(scenario.folderId)));
          setTestCases(current => current.filter(testCase => !subtree.has(testCase.sectionId)));
          setOpenTabIds(remainingTabs);
          setActiveRequestId(current => current && removedRequests.has(current) ? remainingTabs.at(-1) ?? null : current);
        },
      },
    });
  }

  function toggleFolderSharing(folder: CollectionFolder) {
    const canDisable = pairingsLoaded && !pairingError;
    const preview = toggleFolderSharingTree(folders, folder.id, lockedFolderIds, canDisable);
    if (!preview.changed) return;
    markChange(preview.enabled ? 'Enable folder sharing' : 'Stop sharing folder');
    setFolders(current => toggleFolderSharingTree(current, folder.id, lockedFolderIds, canDisable).folders);
  }

  const handleImportCurl = useCallback(
    (curlText: string): string | null => {
      const folderId = folders[0]?.id ?? uid('col');
      const parsed = parseCurlCommand(curlText, folderId);
      if (!parsed) {
        reportResult({ action: 'Import cURL request', ok: false, detail: 'Could not detect a valid HTTP URL in the cURL command.' });
        return 'Could not detect a valid HTTP URL in the cURL command.';
      }
      if (!folders.length) {
        setFolders(current => [...current, { id: folderId, name: 'My Collection', description: '', collectionProfiles: localProfiles() }]);
      }
      const request = { ...parsed, ...requestProfile(profilesForCollection(collectionRoot(parsed.folderId))) };
      markChange("Import cURL request");
      setRequests((prev) => [...prev, request]);
      setOpenTabIds((prev) => [...prev, request.id]);
      setActiveRequestId(parsed.id);
      setActiveScreen('workbench');
      return null;
    },
    [folders, markChange, reportResult]
  );

  const executeRequest = useCallback(
    async (reqToRun: ApiRequest) => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;

      setLoadingRequestId(reqToRun.id);
      const clientStart = performance.now();

      try {
        const applyScriptChanges = (
          changes: Map<string, string>,
          currentRequest: ApiRequest,
          baseEnv: ApiEnvironment | undefined
        ): { request: ApiRequest; env: ApiEnvironment | undefined } => {
          if (!changes.size) return { request: currentRequest, env: baseEnv };
          for (const [key] of changes) {
            if (!key.trim()) throw new Error('Environment variable names cannot be empty.');
          }
          if (currentRequest.collectionProfile) {
            const rootId = collectionRoot(currentRequest.folderId);
            const profiles = profilesForCollection(rootId);
            const activeProfileName = currentRequest.collectionProfile;
            const variables = [...(currentRequest.desktopVariables ?? profiles[activeProfileName] ?? [])];
            for (const [key, value] of changes) {
              const index = variables.findIndex((variable) => variable.key === key && variable.enabled);
              if (index >= 0) variables[index] = { ...variables[index], currentValue: value };
              else variables.push({ id: uid('var'), key, initialValue: '', currentValue: value, enabled: true, isSecret: false });
            }
            const nextProfiles: CollectionVariableProfiles = {
              ...profiles,
              active: activeProfileName,
              [activeProfileName]: variables,
            };
            saveCollectionProfiles(rootId, nextProfiles, 'Update collection variables from script');
            return {
              request: { ...currentRequest, desktopVariables: variables },
              env: baseEnv,
            };
          }
          if (!baseEnv) throw new Error('Select an active environment before setting variables.');
          const applyChanges = (source: EnvironmentVariable[]) => {
            const next = [...source];
            for (const [key, value] of changes) {
              const index = next.findIndex(variable => variable.key === key && variable.enabled);
              if (index >= 0) next[index] = { ...next[index], currentValue: value };
              else next.push({ id: uid('var'), key, initialValue: '', currentValue: value, enabled: true, isSecret: false });
            }
            return next;
          };
          markChange('Update environment from script');
          // baseEnv may carry scenario overrides (test data, credentials): only the
          // keys the script set are written to the stored environment.
          setEnvironments(current => current.map(environment => environment.id === baseEnv.id
            ? { ...environment, variables: applyChanges(environment.variables) }
            : environment));
          return { request: currentRequest, env: { ...baseEnv, variables: applyChanges(baseEnv.variables) } };
        };

        const scriptHttpBridge = async (httpReq: { method: string; url: string; headers: Record<string, string>; body: string }) => {
          const res = await executeDesktop(httpReq, controller.signal);
          return {
            status: res.data.status,
            statusText: res.data.statusText,
            headers: res.data.headers,
            body: res.data.body,
            error: res.data.error,
          };
        };
        const scenarioEnv = mergeScenarioEnvironment(activeEnv, activeScenario);
        const scenarioReq = applyScenarioToRequest(reqToRun, activeScenario);
        const preScriptSource = scenarioReq.preRequestScript === undefined ? DEFAULT_PRE_REQUEST_SCRIPT : scenarioReq.preRequestScript;
        const preEffectiveEnv = environmentForRequest(scenarioReq, scenarioEnv);
        const preResult = await runRequestScript(preScriptSource, preEffectiveEnv, undefined, {
          hasScope: Boolean(scenarioReq.collectionProfile || scenarioEnv),
          request: {
            method: scenarioReq.method,
            url: scenarioReq.url,
            headers: Object.fromEntries(scenarioReq.headers.filter((h) => h.enabled && h.key.trim()).map((h) => [h.key.trim(), h.value])),
            body: scenarioReq.bodyContent,
          },
          onHttpRequest: scriptHttpBridge,
        });
        appendConsoleLogs('Pre-request', scenarioReq.name, preResult.logs);
        const afterPre = applyScriptChanges(preResult.changes, scenarioReq, scenarioEnv);
        const resolved = resolveRequestPayload(afterPre.request, afterPre.env);
        if (autoCookiesRef.current && !Object.keys(resolved.headers).some((k) => k.toLowerCase() === 'cookie')) {
          const cookieHeader = buildCookieHeader(cookiesRef.current, resolved.url);
          if (cookieHeader) {
            resolved.headers = { ...resolved.headers, Cookie: cookieHeader };
          }
        }
        const { ok, status, data } = await executeDesktop(resolved, controller.signal);
        if (ok && !data.error) {
          const postScriptSource = afterPre.request.postRequestScript === undefined ? DEFAULT_POST_REQUEST_SCRIPT : afterPre.request.postRequestScript;
          const postEffectiveEnv = environmentForRequest(afterPre.request, afterPre.env);
          // A broken post-request script must not hide the response the server sent.
          try {
            const postResult = await runRequestScript(
              postScriptSource,
              postEffectiveEnv,
              { body: data.body ?? '', status: data.status, headers: data.headers ?? {} },
              {
                hasScope: Boolean(afterPre.request.collectionProfile || afterPre.env),
                request: { method: resolved.method, url: resolved.url, headers: resolved.headers, body: resolved.body },
                onHttpRequest: scriptHttpBridge,
              }
            );
            appendConsoleLogs('Post-request', scenarioReq.name, postResult.logs);
            applyScriptChanges(postResult.changes, afterPre.request, afterPre.env);
          } catch (scriptError) {
            const message = scriptError instanceof Error ? scriptError.message : String(scriptError);
            appendConsoleLogs('Post-request', scenarioReq.name, [`[error] Post-request script failed: ${message}`]);
            pushNotification({ kind: 'info', title: 'Post-request script failed', detail: message });
          }
        }

        let apiResponse: ApiResponse;
        if (!ok || data.error) {
          const errMsg = data.error || `Request failed with proxy status ${status}`;
          appendConsoleLogs('HTTP', reqToRun.name, [`[error] ${errMsg}`]);
          apiResponse = {
            status,
            statusText: 'Error',
            headers: {},
            cookies: [],
            rawCookies: [],
            body: '',
            sizeBytes: 0,
            durationMs: data.durationMs || Math.round(performance.now() - clientStart),
            finalUrl: resolved.url,
            timestamp: new Date().toISOString(),
            error: errMsg,
            assertionResults: [],
          };
        } else {
          const rawCookies: string[] = Array.isArray(data.cookies) ? data.cookies : [];
          if (autoCookiesRef.current && rawCookies.length > 0) {
            setCookies((prev) => mergeCapturedCookies(prev, rawCookies, data.finalUrl || resolved.url));
          }
          const assertionResults = evaluateAssertions(
            reqToRun.assertions,
            data.status,
            data.durationMs,
            data.headers || {},
            data.body || ''
          );
          if (activeScenario?.expectedStatus && activeScenario.expectedStatus > 0) {
            assertionResults.push({
              ruleId: `scn_status_${activeScenario.id}`,
              label: `Scenario "${activeScenario.name}" status == ${activeScenario.expectedStatus}`,
              passed: data.status === activeScenario.expectedStatus,
              actual: String(data.status),
              expected: String(activeScenario.expectedStatus),
            });
          }
          apiResponse = {
            status: data.status,
            statusText: data.statusText || 'OK',
            headers: data.headers || {},
            cookies: parseSetCookies(rawCookies),
            rawCookies,
            body: data.body ?? '',
            sizeBytes: data.sizeBytes ?? 0,
            durationMs: data.durationMs ?? Math.round(performance.now() - clientStart),
            finalUrl: data.finalUrl || resolved.url,
            timestamp: new Date().toISOString(),
            assertionResults,
          };
        }

        const timeLabel = new Date().toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
        setDevNetworkEntries((prev) => [
          {
            id: uid('net'),
            timestamp: timeLabel,
            method: resolved.method,
            url: apiResponse.finalUrl,
            requestName: reqToRun.name,
            status: apiResponse.status,
            statusText: apiResponse.statusText,
            durationMs: apiResponse.durationMs,
            sizeBytes: apiResponse.sizeBytes,
            requestHeaders: resolved.headers,
            responseHeaders: apiResponse.headers,
            requestBody: resolved.body,
            responseBody: apiResponse.body,
            error: apiResponse.error,
          },
          ...prev.slice(0, 99),
        ]);

        setResponsesById((prev) => ({ ...prev, [reqToRun.id]: apiResponse }));
        setHistory((prev) => [
          {
            id: uid('hist'),
            requestId: reqToRun.id,
            requestName: reqToRun.name,
            method: reqToRun.method,
            resolvedUrl: apiResponse.finalUrl,
            requestHeaders: resolved.headers,
            requestBody: resolved.body,
            response: apiResponse,
            environmentName: [activeEnv?.name, reqToRun.collectionProfile].filter(Boolean).join(' · ') || 'None',
          },
          ...prev,
        ]);
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        appendConsoleLogs('Script/HTTP', reqToRun.name, [`[error] ${errMsg}`]);
        const failResponse: ApiResponse = {
          status: 0,
          statusText: 'Network Error',
          headers: {},
          cookies: [],
          rawCookies: [],
          body: '',
          sizeBytes: 0,
          durationMs: Math.round(performance.now() - clientStart),
          finalUrl: reqToRun.url,
          timestamp: new Date().toISOString(),
          error: errMsg,
          assertionResults: [],
        };
        setResponsesById((prev) => ({ ...prev, [reqToRun.id]: failResponse }));
      } finally {
        if (abortControllerRef.current === controller) setLoadingRequestId(null);
      }
    },
    [activeEnv, activeScenario, appendConsoleLogs]
  );

  // Global keyboard shortcuts (Cmd+K, Cmd+Enter, Cmd+S, Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (variableEdit || collectionEdit || settingsOpen || onlineOpen || results.length) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        if (activeScreen === 'workbench' && activeRequest) {
          e.preventDefault();
          executeRequest(activeRequest);
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        if (activeScreen === 'workbench' && activeRequest) {
          e.preventDefault();
          handleSaveRequest();
        }
      } else if (e.key === 'Escape') {
        setPaletteOpen(false);
        setImportCurlOpen(false);
        setEnvMenuOpen(false);
        setAccountMenuOpen(false);
        setNotifMenuOpen(false);
        setSharingMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeScreen, activeRequest, executeRequest, handleSaveRequest, variableEdit, collectionEdit, settingsOpen, onlineOpen, results.length]);

  // Resizable Sidebar drag handler
  const startSidebarResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const initialW = sidebarWidth;
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(420, Math.max(200, initialW + (ev.clientX - startX)));
      setSidebarWidth(next);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // Resizable Request/Response split drag handler
  const effectiveOrientation: SplitOrientation = isCompactViewport ? 'vertical' : splitOrientation;

  const startSplitResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();

    const onMove = (ev: MouseEvent) => {
      if (effectiveOrientation === 'horizontal') {
        const ratio = (ev.clientX - rect.left) / rect.width;
        setSplitRatio(Math.min(0.75, Math.max(0.25, ratio)));
      } else {
        const ratio = (ev.clientY - rect.top) / rect.height;
        setSplitRatio(Math.min(0.78, Math.max(0.22, ratio)));
      }
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // URL Input change with two-way query param parsing
  const handleUrlInputChange = (nextUrl: string) => {
    if (!activeRequest) return;
    const parsedParams = parseParamsFromUrl(nextUrl);
    const disabledParams = activeRequest.params.filter((p) => !p.enabled);
    handleDraftChange({
      ...activeRequest,
      url: nextUrl,
      params: [...parsedParams, ...disabledParams],
    });
  };

  // Environment CRUD handlers
  const selectEnvironment = (id: string) => {
    if (id === activeEnvId) return;
    markChange('Set active environment');
    setActiveEnvId(id);
  };

  const handleUpdateEnvironment = (updated: ApiEnvironment) => {
    const name = updated.name.trim();
    if (!name) {
      reportResult({ action: 'Save environment', ok: false, detail: 'Give the environment a name before saving.' });
      return;
    }
    markChange("Save environment");
    setEnvironments((prev) => prev.map((e) => (e.id === updated.id ? { ...updated, name } : e)));
    setEnvironmentDrafts(current => {
      const next = { ...current };
      delete next[updated.id];
      return next;
    });
  };

  const handleCreateEnvironment = () => {
    const newEnv: ApiEnvironment = {
      id: uid('env'),
      name: `Environment ${environments.length + 1}`,
      description: 'Custom workspace variables',
      variables: [
        {
          id: uid('var'),
          key: 'baseUrl',
          initialValue: '/api/sandbox',
          currentValue: '/api/sandbox',
          isSecret: false,
          enabled: true,
        },
      ],
    };
    markChange("Create environment");
    setEnvironments((prev) => [...prev, newEnv]);
    setActiveEnvId(newEnv.id);
  };

  const handleDuplicateEnvironment = (id: string) => {
    const src = environments.find((e) => e.id === id);
    if (!src) return;
    const copy: ApiEnvironment = {
      ...JSON.parse(JSON.stringify(src)),
      id: uid('env'),
      name: `${src.name} (Copy)`,
    };
    markChange("Duplicate environment");
    setEnvironments((prev) => [...prev, copy]);
  };

  const handleDeleteEnvironment = (id: string) => {
    if (environments.length <= 1) return;
    const target = environments.find((e) => e.id === id);
    if (!target) return;
    reportResult({
      action: 'Delete environment',
      ok: false,
      detail: `Delete “${target.name}” and its ${target.variables.length} variable${target.variables.length === 1 ? '' : 's'}?`,
      confirmation: {
        title: 'Delete environment?',
        label: 'Delete environment',
        run: () => {
          markChange('Delete environment');
          setEnvironments(current => current.filter((e) => e.id !== id));
          setEnvironmentDrafts(current => {
            const next = { ...current };
            delete next[id];
            return next;
          });
          setActiveEnvId(current => (current === id ? environments.find((e) => e.id !== id)?.id ?? '' : current));
        },
      },
    });
  };

  const activeResponse = activeRequest ? responsesById[activeRequest.id] || null : null;
  const isSendingActive = Boolean(activeRequest && loadingRequestId === activeRequest.id);
  const isDirtyActive = Boolean(activeRequest && dirtyRequestIds.has(activeRequest.id));

  // The sidebar and response are expensive to draw. With stable callbacks and memo they
  // skip re-rendering while you type in the request editor.
  const sidebarActions = {
    onSelectRequest: useStableCallback(handleSelectRequest),
    onCreateRequest: useStableCallback(handleCreateRequest),
    onRenameRequest: useStableCallback(handleRenameRequest),
    onDuplicateRequest: useStableCallback(handleDuplicateRequest),
    onDeleteRequest: useStableCallback(handleDeleteRequest),
    onCreateFolder: useStableCallback(handleCreateFolder),
    onRenameFolder: useStableCallback(handleRenameFolder),
    onDuplicateFolder: useStableCallback(handleDuplicateFolder),
    onDeleteFolder: useStableCallback(handleDeleteFolder),
    onReorderFolder: useStableCallback(handleReorderFolder),
    onToggleFolderSharing: useStableCallback(toggleFolderSharing),
    onOpenOnlineRequest: useStableCallback(openOnlineRequest),
    onOpenImportCurl: useStableCallback(() => setImportCurlOpen(true)),
    onImportPostman: useStableCallback(importCollection),
    onExportPostman: useStableCallback(exportCollection),
    onOpenFolder: useStableCallback((id: string) => setCollectionEdit(collectionRoot(id))),
  };
  const sendActive = useStableCallback(() => { if (activeRequest) void executeRequest(activeRequest); });
  const cancelActive = useStableCallback(() => {
    abortControllerRef.current?.abort();
    setLoadingRequestId(null);
  });
  const clearActiveTimeline = useStableCallback(() => {
    if (activeRequest) setHistory(prev => prev.filter(h => h.requestId !== activeRequest.id));
  });
  const activeTimeline = useMemo(() => history.filter(h => h.requestId === activeRequestId), [history, activeRequestId]);

  const navItems: Array<{ id: ActiveScreen; label: string; icon: React.ReactNode }> = [
    { id: 'workbench', label: 'Workbench', icon: <FolderTree className="w-3.5 h-3.5" /> },
    { id: 'environments', label: 'Environments', icon: <Globe className="w-3.5 h-3.5" /> },
    { id: 'runner', label: 'Runner', icon: <Play className="w-3.5 h-3.5" /> },
    { id: 'testrail', label: 'TestRail', icon: <ClipboardList className="w-3.5 h-3.5" /> },
    { id: 'history', label: 'History', icon: <History className="w-3.5 h-3.5" /> },
    { id: 'mcp', label: 'MCP', icon: <Server className="w-3.5 h-3.5" /> },
  ];

  return (
    <div className="postdove-shell h-screen w-screen flex flex-col overflow-hidden bg-ui-canvas text-ui-ink">
      {/* Top IDE Bar */}
      <header
        data-tauri-drag-region
        className={`h-[48px] ${isTauri() ? 'pl-3 pr-0' : 'px-3'} bg-ui-surface border-b border-ui-border flex items-center justify-between gap-2 shrink-0 z-30 select-none`}
      >
        {/* Left: Brand & Screen Navigation */}
        <div className="flex items-center gap-3 shrink-0">
          <div data-tauri-drag-region className="flex items-center gap-2 shrink-0">
            {isCompactViewport && activeScreen === 'workbench' && (
              <button
                type="button"
                onClick={() => setMobileDrawerOpen(true)}
                aria-label="Open collections drawer"
                className="p-1.5 rounded-[4px] text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated cursor-pointer"
              >
                <Menu className="w-4 h-4" />
              </button>
            )}
            <span data-tauri-drag-region aria-label="PostDove" role="img" className="inline-flex items-center text-[15px] font-semibold tracking-[-0.02em] text-ui-ink whitespace-nowrap shrink-0">
              <span aria-hidden="true">PostDo</span>
              <svg viewBox="0 0 24 24" className="h-[18px] w-[18px] shrink-0 text-ui-accent" fill="currentColor" aria-hidden="true">
                <path d="M1.5 3.5c3.8 1.3 7.1 4 10.5 8.4l2.1-3.2c.8-1.2 1.9-1.5 3-1l2-1-.8 2.1c3-3.2 4.2-4.1 4.2-4.1-.9 4.4-3 7.9-7.3 10.2L12 21l-3.2-5.6C4.7 13.6 2.8 9.8 1.5 3.5Z" />
              </svg>
              <span aria-hidden="true">e</span>
            </span>
          </div>

          <nav className="flex items-center gap-0.5 shrink-0 rounded-[10px] border border-ui-border bg-ui-canvas p-[3px]">
            {navItems.map((item) => {
              const active = activeScreen === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveScreen(item.id)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[7px] text-[12px] font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? 'bg-ui-hover text-ui-strong'
                      : 'text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated'
                  }`}
                >
                  <span className={active ? 'text-ui-accent' : 'text-ui-muted'}>
                    {item.icon}
                  </span>
                  <span>{item.label}</span>
                  {item.id === 'history' && history.length > 0 && (
                    <span className="font-mono text-[10px] text-ui-muted tabular-nums">
                      {Math.min(history.length, 60)}
                    </span>
                  )}
                  {item.id === 'mcp' && (
                    <span
                      className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded-full font-mono text-[10px] ${
                        mcpStatus?.running
                          ? 'bg-ui-green/15 text-ui-green'
                          : 'bg-ui-canvas text-ui-muted'
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          mcpStatus?.running ? 'bg-ui-green' : 'bg-ui-muted'
                        }`}
                      />
                      {mcpStatus?.running ? `:${mcpStatus.port}` : 'OFF'}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Flexible Window Drag Area */}
        <div data-tauri-drag-region className="flex-1 self-stretch min-w-[8px]" />

        {/* Right: Command Palette + Environment Selector + Window Controls */}
        <div className={`flex items-center gap-1.5 shrink-0 ${isTauri() ? 'h-full' : ''}`}>
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="hidden sm:inline-flex items-center gap-2 h-[28px] px-2.5 bg-ui-canvas hover:bg-ui-elevated border border-ui-border rounded-[4px] text-[12px] text-ui-secondary hover:text-ui-ink transition-colors cursor-pointer whitespace-nowrap"
          >
            <Search className="w-3.5 h-3.5 text-ui-muted" />
            <span>Search</span>
            <kbd className="font-mono text-[10px] text-ui-muted pl-1.5">{MOD_KEY}K</kbd>
          </button>

          {/* Environment Dropdown */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setEnvMenuOpen((o) => !o)}
              title={envLabelTitle}
              className="inline-flex items-center gap-2 h-[28px] px-2.5 bg-ui-elevated hover:bg-ui-hover border border-ui-border rounded-[4px] text-[12px] font-medium text-ui-ink transition-colors cursor-pointer whitespace-nowrap"
            >
              <Globe className="w-3.5 h-3.5 text-ui-green" />
              <span className="max-w-[140px] truncate">{activeEnv?.name || 'No Env'}</span>
              {activeProfileName && (
                <span className="max-w-[80px] truncate text-[11px] font-normal text-ui-muted">· {activeProfileName}</span>
              )}
              <ChevronDown className="w-3.5 h-3.5 text-ui-secondary" />
            </button>

            {envMenuOpen && (
              <>
                <div
                  className="fixed inset-0 z-40"
                  onClick={() => setEnvMenuOpen(false)}
                />
                <div className="absolute right-0 mt-1.5 w-[230px] rounded-[6px] bg-ui-elevated border border-ui-border ide-shadow py-1 z-50">
                  <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.04em] text-ui-muted">
                    Active Environment
                  </div>
                  {environments.map((env) => (
                    <button
                      key={env.id}
                      type="button"
                      onClick={() => {
                        selectEnvironment(env.id);
                        setEnvMenuOpen(false);
                      }}
                      className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-[12px] text-left hover:bg-ui-border/70 transition-colors cursor-pointer"
                    >
                      <span
                        className={
                          env.id === activeEnv?.id
                            ? 'text-ui-ink font-medium'
                            : 'text-ui-secondary'
                        }
                      >
                        {env.name}
                      </span>
                      {env.id === activeEnv?.id && (
                        <Check className="w-3.5 h-3.5 text-ui-accent" />
                      )}
                    </button>
                  ))}
                  <div className="my-1 border-t border-ui-border" />
                  <button
                    type="button"
                    onClick={() => {
                      setEnvMenuOpen(false);
                      setActiveScreen('environments');
                    }}
                    className="w-full px-2.5 py-1.5 text-[12px] text-left text-ui-secondary hover:text-ui-ink hover:bg-ui-border/70 cursor-pointer"
                  >
                    Manage Variables...
                  </button>
                </div>
              </>
            )}
          </div>

          {/* Account Menu & Quick Logout */}
          <div className="relative">
            <button
              type="button"
              aria-label="Account menu"
              aria-haspopup="menu"
              aria-expanded={accountMenuOpen}
              title={accountProfile?.email ? `Account: ${accountProfile.email}` : 'Account'}
              onClick={() => {
                setNotifMenuOpen(false);
                setEnvMenuOpen(false);
                setAccountMenuOpen((o) => !o);
              }}
              className="relative inline-flex items-center justify-center h-[28px] w-[28px] bg-ui-elevated hover:bg-ui-hover border border-ui-border rounded-[4px] text-[12px] font-medium text-ui-ink transition-colors cursor-pointer"
            >
              <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-ui-accent/20 text-ui-accent text-[11px] font-bold">
                {accountProfile?.email?.[0]?.toUpperCase() || <User className="w-3.5 h-3.5" />}
              </span>
              <span
                className={`absolute bottom-0.5 right-0.5 w-1.5 h-1.5 rounded-full ring-1 ring-ui-surface ${
                  driveConnected ? 'bg-ui-green' : 'bg-ui-amber'
                }`}
              />
            </button>

            {accountMenuOpen && (
              <>
                <div
                  className="fixed inset-0 z-40"
                  onClick={() => setAccountMenuOpen(false)}
                />
                <div
                  role="menu"
                  aria-label="Account actions"
                  className="absolute right-0 mt-1.5 w-[250px] rounded-[6px] bg-ui-elevated border border-ui-border ide-shadow p-1.5 z-50 text-[12px]"
                >
                  <div className="px-2 py-1.5 space-y-0.5 border-b border-ui-border mb-1">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-ui-muted">
                      Signed in account
                    </div>
                    {accountProfile?.name && (
                      <div className="font-semibold text-ui-ink truncate">{accountProfile.name}</div>
                    )}
                    <div className="font-mono text-[11px] text-ui-secondary truncate">
                      {accountProfile?.email || (isTauri() ? 'Desktop Session' : 'Web Session')}
                    </div>
                    <div className="pt-1 flex items-center gap-1.5 text-[11px]">
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          driveConnected ? 'bg-ui-green' : 'bg-ui-amber'
                        }`}
                      />
                      <span className="text-ui-muted">
                        {driveConnected ? 'Google Drive connected' : 'Google Drive disconnected'}
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    role="menuitem"
                    disabled={accountBusy}
                    onClick={async () => {
                      setAccountBusy(true);
                      try {
                        if (isTauri()) {
                          const prof = await invoke<GoogleAccountProfile>('google_login', { drive: true });
                          setAccountProfile(prof);
                        } else {
                          const prof = await reconnectWebDrive();
                          if (prof) setAccountProfile(prof);
                        }
                        setDriveConnected(true);
                      } finally {
                        setAccountBusy(false);
                      }
                    }}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-[4px] text-left text-ui-secondary hover:text-ui-ink hover:bg-ui-border/70 cursor-pointer disabled:opacity-50"
                  >
                    <Cloud className="w-3.5 h-3.5 text-ui-sky" />
                    <span>{driveConnected ? 'Reconnect Google Drive' : 'Connect Google Drive'}</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAccountMenuOpen(false);
                      settingsDialog.current?.showModal();
                      setSettingsOpen(true);
                    }}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-[4px] text-left text-ui-secondary hover:text-ui-ink hover:bg-ui-border/70 cursor-pointer"
                  >
                    <Settings className="w-3.5 h-3.5" />
                    <span>Appearance</span>
                  </button>

                  {isTauri() && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setAccountMenuOpen(false);
                        void invoke('reset_window_size').catch(() => {});
                      }}
                      className="w-full flex items-center gap-2 px-2 py-1.5 rounded-[4px] text-left text-ui-secondary hover:text-ui-ink hover:bg-ui-border/70 cursor-pointer"
                    >
                      <Columns2 className="w-3.5 h-3.5" />
                      <span>Reset Auto Window Size</span>
                    </button>
                  )}
                  <div className="my-1 border-t border-ui-border" />

                  <button
                    type="button"
                    role="menuitem"
                    disabled={accountBusy}
                    onClick={async () => {
                      setAccountBusy(true);
                      try {
                        await flushWorkspaceSave();
                        if (isTauri()) {
                          await invoke('google_logout');
                        }
                        setAccountMenuOpen(false);
                        onLogout();
                      } finally {
                        setAccountBusy(false);
                      }
                    }}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-[4px] text-left font-medium text-ui-danger hover:bg-ui-danger/12 cursor-pointer disabled:opacity-50"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>{accountBusy ? 'Signing out...' : 'Sign out'}</span>
                  </button>
                </div>
              </>
            )}
          </div>

          {/* Notifications Bell (right of Account) */}
          <div className="relative">
            <button
              type="button"
              aria-label={unreadNotifCount > 0 ? `Notifications (${unreadNotifCount} unread)` : 'Notifications'}
              aria-haspopup="menu"
              aria-expanded={notifMenuOpen}
              title="Notifications & Invitations"
              onClick={() => {
                setAccountMenuOpen(false);
                setEnvMenuOpen(false);
                setNotifMenuOpen((o) => !o);
              }}
              className="relative inline-flex items-center justify-center h-[28px] w-[28px] bg-ui-elevated hover:bg-ui-hover border border-ui-border rounded-[4px] text-ui-secondary hover:text-ui-ink transition-colors cursor-pointer"
            >
              <Bell className={`w-3.5 h-3.5 ${unreadNotifCount > 0 ? 'text-ui-accent' : ''}`} aria-hidden="true" />
              {unreadNotifCount > 0 && (
                <span className="absolute -top-1 -right-1 min-w-[15px] h-[15px] px-1 rounded-full bg-ui-accent text-[9.5px] font-bold leading-[15px] text-ui-on-accent text-center tabular-nums animate-pulse">
                  {unreadNotifCount > 9 ? '9+' : unreadNotifCount}
                </span>
              )}
            </button>

            {notifToast && !notifMenuOpen && (
              <div
                role="status"
                className="absolute right-0 mt-2 w-[290px] rounded-[7px] border border-ui-accent/45 bg-ui-surface p-2.5 text-[11.5px] text-ui-ink shadow-2xl z-50"
              >
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setNotifToast(null);
                      setNotifMenuOpen(true);
                    }}
                    className="min-w-0 flex-1 text-left cursor-pointer"
                  >
                    <p className="font-semibold text-ui-accent">{notifToast.title}</p>
                    <p className="mt-0.5 text-ui-secondary line-clamp-2 break-words">{notifToast.detail}</p>
                  </button>
                  <button
                    type="button"
                    aria-label="Dismiss notification"
                    onClick={() => setNotifToast(null)}
                    className="shrink-0 cursor-pointer rounded p-0.5 text-ui-muted hover:bg-ui-hover hover:text-ui-ink"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}

            {notifMenuOpen && (
              <>
                <div
                  className="fixed inset-0 z-40"
                  onClick={() => setNotifMenuOpen(false)}
                />
                <div
                  role="menu"
                  aria-label="Notifications"
                  className="absolute right-0 mt-1.5 w-[320px] max-h-[70vh] flex flex-col rounded-[7px] bg-ui-elevated border border-ui-border ide-shadow z-50 text-[12px] overflow-hidden"
                >
                  <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-ui-border bg-ui-surface/60">
                    <div className="flex items-center gap-1.5 font-semibold text-ui-ink">
                      <Bell className="w-3.5 h-3.5 text-ui-accent" aria-hidden="true" />
                      <span>Notifications</span>
                      {unreadNotifCount > 0 && (
                        <span className="rounded-full bg-ui-accent/15 px-1.5 py-0.2 font-mono text-[10px] text-ui-accent">
                          {unreadNotifCount}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 text-[11px]">
                      {notifications.some(n => !n.read) && (
                        <button
                          type="button"
                          onClick={() => setNotifications(prev => prev.map(n => ({ ...n, read: true })))}
                          className="cursor-pointer rounded px-1.5 py-0.5 text-ui-secondary hover:bg-ui-hover hover:text-ui-ink"
                        >
                          Mark read
                        </button>
                      )}
                      {notifications.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setNotifications([])}
                          className="cursor-pointer rounded px-1.5 py-0.5 text-ui-secondary hover:bg-ui-hover hover:text-ui-ink"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex-1 overflow-y-auto divide-y divide-ui-border/70">
                    {invitations.filter(inv => !inv.accepted).map(inv => (
                      <div key={inv.id} className="p-2.5 space-y-2 bg-ui-accent/5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-[11px] font-semibold text-ui-accent">Online Sharing Invitation</p>
                            <p className="font-mono text-[11px] text-ui-ink break-all mt-0.5">{inv.sender}</p>
                            <p className="text-[11px] text-ui-secondary">Invited you to collaborate on a shared collection.</p>
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={notifBusyId === inv.id}
                            onClick={async () => {
                              setNotifBusyId(inv.id);
                              try {
                                if (isTauri()) await invoke('firebase_accept', { id: inv.id });
                                else await webFirebaseAccept(inv.id);
                                setInvitations(curr => curr.map(item => (item.id === inv.id ? { ...item, accepted: true } : item)));
                                setNotifMenuOpen(false);
                                setActiveScreen('workbench');
                                if (isCompactViewport) setMobileDrawerOpen(true);
                                else setSidebarOpen(true);
                              } catch (err) {
                                reportResult({ action: 'Accept invitation', ok: false, detail: String(err) });
                              } finally {
                                setNotifBusyId(null);
                              }
                            }}
                            className="cursor-pointer rounded bg-ui-accent px-2.5 py-1 text-[11px] font-semibold text-ui-on-accent hover:bg-ui-accent-hover disabled:opacity-50"
                          >
                            {notifBusyId === inv.id ? 'Accepting…' : 'Accept'}
                          </button>
                          <button
                            type="button"
                            disabled={notifBusyId === inv.id}
                            onClick={async () => {
                              setNotifBusyId(inv.id);
                              try {
                                if (isTauri()) await invoke('firebase_dismiss', { id: inv.id });
                                else await webFirebaseDismiss(inv.id);
                                setInvitations(curr => curr.filter(item => item.id !== inv.id));
                                forgetInvitationSnapshot(inv.id);
                              } catch (err) {
                                reportResult({ action: 'Decline invitation', ok: false, detail: String(err) });
                              } finally {
                                setNotifBusyId(null);
                              }
                            }}
                            className="cursor-pointer rounded border border-ui-border bg-ui-surface px-2.5 py-1 text-[11px] text-ui-secondary hover:bg-ui-hover hover:text-ui-ink disabled:opacity-50"
                          >
                            Decline
                          </button>
                        </div>
                      </div>
                    ))}

                    {notifications.map(notif => (
                      <button
                        key={notif.id}
                        type="button"
                        onClick={() => {
                          setNotifications(prev => prev.map(n => (n.id === notif.id ? { ...n, read: true } : n)));
                          if (notif.requestId && requestsById.has(notif.requestId)) {
                            handleSelectRequest(notif.requestId);
                            setActiveScreen('workbench');
                          } else {
                            setOnlineOpen(true);
                          }
                          setNotifMenuOpen(false);
                        }}
                        className={`w-full text-left p-2.5 hover:bg-ui-hover/70 transition-colors cursor-pointer ${
                          notif.read ? 'opacity-75' : 'bg-ui-surface/40'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className={`text-[11px] font-semibold ${
                            notif.kind === 'conflict' ? 'text-ui-amber' : 'text-ui-sky'
                          }`}>
                            {notif.title}
                          </span>
                          <span className="font-mono text-[10px] text-ui-muted shrink-0">
                            {new Date(notif.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                        {notif.email && (
                          <p className="font-mono text-[10.5px] text-ui-ink truncate mt-0.5">{notif.email}</p>
                        )}
                        <p className="text-[11px] text-ui-secondary line-clamp-2 mt-0.5">{notif.detail}</p>
                      </button>
                    ))}

                    {pendingInvitations === 0 && notifications.length === 0 && (
                      <div className="px-4 py-5 text-center space-y-2 text-[11.5px] text-ui-muted">
                        <p>No notifications yet.</p>
                        {!isTauri() && !webFirebaseConfigured && (
                          <p className="text-[11px] leading-relaxed text-ui-secondary">
                            Live invitation alerts require Firebase Web config or PostDove Desktop. On Web, click{' '}
                            <span className="font-medium text-ui-ink">Copy link</span> on the sender&apos;s pairing and open it in{' '}
                            <span className="font-medium text-ui-ink">Online Sharing</span>.
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="border-t border-ui-border bg-ui-surface/60 px-2.5 py-1.5 flex justify-end">
                    <button
                      type="button"
                      onClick={() => {
                        setNotifMenuOpen(false);
                        setOnlineOpen(true);
                      }}
                      className="cursor-pointer text-[11px] font-medium text-ui-accent hover:underline"
                    >
                      Open Online Sharing
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
          <WindowTitleControls heightClass="h-[42px]" />
        </div>
      </header>

      {/* Main Workspace Area */}
      <div className="flex-1 min-h-0 flex overflow-hidden relative">
        {activeScreen === 'workbench' && (
          <>
            {/* Desktop Resizable Sidebar */}
            {!isCompactViewport && sidebarOpen && (
              <>
                <Sidebar
                  folders={folders}
                  requests={requests}
                  activeRequestId={activeRequestId}
                  dirtyRequestIds={dirtyRequestIds}
                  onSelectRequest={sidebarActions.onSelectRequest}
                  onCreateRequest={sidebarActions.onCreateRequest}
                  onRenameRequest={sidebarActions.onRenameRequest}
                  onDuplicateRequest={sidebarActions.onDuplicateRequest}
                  onDeleteRequest={sidebarActions.onDeleteRequest}
                  onCreateFolder={sidebarActions.onCreateFolder}
                  onRenameFolder={sidebarActions.onRenameFolder}
                  onDuplicateFolder={sidebarActions.onDuplicateFolder}
                  onDeleteFolder={sidebarActions.onDeleteFolder}
                  onReorderFolder={sidebarActions.onReorderFolder}
                  onToggleFolderSharing={sidebarActions.onToggleFolderSharing}
                  lockedFolderIds={lockedFolderIds}
                  sharingStatusUnavailable={!pairingsLoaded || !!pairingError}
                  lanSharing={Boolean(lanSharing)}
                  sharedSnapshot={viewerAddress ? sharedSnapshot : undefined}
                  onlineSnapshot={onlineSnapshot}
                  onOpenOnlineRequest={sidebarActions.onOpenOnlineRequest}
                  onOpenImportCurl={sidebarActions.onOpenImportCurl}
                  onImportPostman={isTauri() ? sidebarActions.onImportPostman : undefined}
                  onExportPostman={isTauri() ? sidebarActions.onExportPostman : undefined}
                  onOpenFolder={sidebarActions.onOpenFolder}
                  width={sidebarWidth}
                />
                {/* 1px border + 6px invisible drag handle */}
                <div
                  role="separator"
                  aria-orientation="vertical"
                  onMouseDown={startSidebarResize}
                  className="relative w-0 cursor-col-resize z-20 group"
                >
                  <div className="absolute inset-y-0 -left-[3px] w-[7px] group-hover:bg-ui-accent/40 transition-colors" />
                </div>
              </>
            )}

            {/* Mobile / Tablet Overlay Drawer */}
            {isCompactViewport && mobileDrawerOpen && (
              <div
                className="fixed inset-0 z-40 flex bg-black/60"
                onClick={() => setMobileDrawerOpen(false)}
              >
                <div onClick={(e) => e.stopPropagation()} className="h-full">
                  <Sidebar
                    folders={folders}
                    requests={requests}
                    activeRequestId={activeRequestId}
                    dirtyRequestIds={dirtyRequestIds}
                    onSelectRequest={sidebarActions.onSelectRequest}
                    onCreateRequest={sidebarActions.onCreateRequest}
                    onRenameRequest={sidebarActions.onRenameRequest}
                    onDuplicateRequest={sidebarActions.onDuplicateRequest}
                    onDeleteRequest={sidebarActions.onDeleteRequest}
                    onCreateFolder={sidebarActions.onCreateFolder}
                    onRenameFolder={sidebarActions.onRenameFolder}
                    onDuplicateFolder={sidebarActions.onDuplicateFolder}
                    onDeleteFolder={sidebarActions.onDeleteFolder}
                    onReorderFolder={sidebarActions.onReorderFolder}
                    onToggleFolderSharing={sidebarActions.onToggleFolderSharing}
                  lockedFolderIds={lockedFolderIds}
                  sharingStatusUnavailable={!pairingsLoaded || !!pairingError}
                    lanSharing={Boolean(lanSharing)}
                    sharedSnapshot={viewerAddress ? sharedSnapshot : undefined}
                    onlineSnapshot={onlineSnapshot}
                  onOpenOnlineRequest={sidebarActions.onOpenOnlineRequest}
                    onOpenFolder={id => {
                      setMobileDrawerOpen(false);
                      setCollectionEdit(collectionRoot(id));
                    }}
                    onOpenImportCurl={() => {
                      setMobileDrawerOpen(false);
                      setImportCurlOpen(true);
                    }}
                    onImportPostman={isTauri() ? () => {
                      setMobileDrawerOpen(false);
                      void importCollection();
                    } : undefined}
                    onExportPostman={isTauri() ? sidebarActions.onExportPostman : undefined}
                    width={280}
                    isOverlay
                    onCloseOverlay={() => setMobileDrawerOpen(false)}
                  />
                </div>
              </div>
            )}

            {/* Central Workbench Pane */}
            <div className="flex-1 min-w-0 flex flex-col overflow-hidden bg-ui-canvas">
              {/* Open Tabs Bar */}
              <div className="h-[34px] bg-ui-surface border-b border-ui-border flex items-center justify-between pr-2 shrink-0">
                <div
                  ref={tabStripRef}
                  onWheel={(event) => {
                    // Mouse wheel scrolls the tab strip sideways, since its scrollbar is hidden.
                    const strip = event.currentTarget;
                    if (strip.scrollWidth > strip.clientWidth && Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
                      strip.scrollLeft += event.deltaY;
                    }
                  }}
                  className="request-tab-strip relative flex items-end h-full overflow-x-auto min-w-0"
                >
                  {openTabIds.map((tabId) => {
                    const req = drafts[tabId] ?? requestsById.get(tabId) ?? onlineRequests.get(tabId);
                    if (!req) return null;
                    const isActive = tabId === activeRequestId;
                    const isDirty = dirtyRequestIds.has(tabId);
                    return (
                      <div
                        key={tabId}
                        data-tab-id={tabId}
                        onClick={() => setActiveRequestId(tabId)}
                        className={`group relative flex items-center gap-2 h-[33px] px-3 border-r border-ui-border cursor-pointer select-none transition-colors shrink-0 max-w-[210px] ${
                          isActive
                            ? 'bg-ui-elevated text-ui-ink rounded-t-[8px]'
                            : 'bg-ui-surface text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated/50'
                        }`}
                      >
                        {isActive && (
                          <span
                            aria-hidden="true"
                            className="request-tab-indicator absolute top-0 left-0 right-0 h-[2px] bg-ui-accent"
                          />
                        )}
                        <MethodBadge method={req.method} compact />
                        <span className="text-[12px] truncate">{req.name}</span>
                        {isDirty && (
                          <span
                            className="w-1.5 h-1.5 rounded-full bg-ui-accent shrink-0"
                            title="Unsaved changes"
                          />
                        )}
                        <button
                          type="button"
                          onClick={(e) => handleCloseTab(tabId, e)}
                          aria-label={`Close ${req.name}`}
                          className="p-0.5 rounded-[3px] text-ui-muted opacity-60 group-hover:opacity-100 hover:text-ui-ink hover:bg-ui-border cursor-pointer shrink-0"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => handleCreateRequest(folders[0]?.id || '')}
                    title="New Request Tab"
                    className="h-[33px] px-2.5 text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated/50 transition-colors cursor-pointer shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* Layout Orientation Toggle */}
                {!isCompactViewport && (
                  <div className="flex items-center gap-0.5 p-0.5 bg-ui-canvas border border-ui-border rounded-[4px] shrink-0">
                    <button
                      type="button"
                      onClick={() => setSplitOrientation('horizontal')}
                      title="Side-by-side split"
                      className={`p-1 rounded-[3px] transition-colors cursor-pointer ${
                        splitOrientation === 'horizontal'
                          ? 'bg-ui-elevated text-ui-ink'
                          : 'text-ui-muted hover:text-ui-ink'
                      }`}
                    >
                      <Columns2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setSplitOrientation('vertical')}
                      title="Stacked vertical split"
                      className={`p-1 rounded-[3px] transition-colors cursor-pointer ${
                        splitOrientation === 'vertical'
                          ? 'bg-ui-elevated text-ui-ink'
                          : 'text-ui-muted hover:text-ui-ink'
                      }`}
                    >
                      <Rows2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>

              {activeRequest ? (
                <>
                  {/* Request Breadcrumb & Unified URL Execution Bar */}
                  <div className="px-3 py-2.5 bg-ui-surface border-b border-ui-border space-y-2 shrink-0">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex flex-1 items-center gap-1.5 min-w-0 text-[12px]">
                        <span className="text-ui-muted truncate max-w-[160px] shrink-0">
                          {activeFolder?.name || 'Collection'}
                        </span>
                        <span className="text-ui-muted">/</span>
                        <input
                          type="text"
                          value={activeRequest.name}
                          onChange={(e) =>
                            handleDraftChange({ ...activeRequest, name: e.target.value })
                          }
                          aria-label="Request name"
                          title={activeRequest.name}
                          className="flex-1 truncate bg-transparent font-semibold text-ui-ink px-1.5 py-0.5 -ml-1 rounded-[4px] border border-transparent hover:border-ui-border focus:border-ui-accent focus:bg-ui-canvas focus:outline-none min-w-[140px] max-w-[520px]"
                        />
                      </div>

                      <div className="flex shrink items-center gap-2 min-w-0">
                        {workbenchScenarios.length > 0 && (
                          <select
                            aria-label="Active test scenario"
                            value={activeScenario?.id ?? ''}
                            onChange={(e) => setActiveScenarioId(e.target.value)}
                            className="h-[24px] w-[150px] px-2 rounded-[4px] border border-ui-border bg-ui-canvas text-[11px] text-ui-ink focus:outline-none focus:border-ui-accent shrink-0"
                            title="Pilih skenario data (role, email, password) untuk mengetes endpoint ini"
                          >
                            <option value="">Scenario: Default</option>
                            {workbenchScenarios.map((scn) => (
                              <option key={scn.id} value={scn.id}>
                                {scn.name}{scn.role ? ` (${scn.role})` : ''}
                              </option>
                            ))}
                          </select>
                        )}
                        {resolvedPreview && (
                          <div
                            className="hidden lg:flex items-center gap-1.5 font-mono text-[11px] text-ui-muted truncate max-w-[280px]"
                            title={resolvedPreview}
                          >
                            <span className="shrink-0">Resolved:</span>
                            <span className="text-ui-secondary truncate">{resolvedPreview}</span>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Unified Method + URL + Save + Send Group */}
                    <div className="flex items-center gap-2">
                      <div className="flex-1 flex items-center h-[36px] bg-ui-canvas border border-ui-border focus-within:border-ui-accent rounded-[4px] overflow-hidden transition-colors">
                        <select
                          value={activeRequest.method}
                          onChange={(e) =>
                            handleDraftChange({
                              ...activeRequest,
                              method: e.target.value as HttpMethod,
                            })
                          }
                          aria-label="HTTP Method"
                          className={`h-full pl-2.5 pr-2 bg-ui-canvas border-r border-ui-border font-mono text-[12px] font-bold uppercase focus:outline-none cursor-pointer ${
                            (METHOD_STYLES[activeRequest.method] ?? METHOD_STYLES.GET).text
                          }`}
                        >
                          {Array.from(new Set<HttpMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', activeRequest.method])).map((m) => (
                            <option
                              key={m}
                              value={m}
                              className="bg-ui-elevated text-ui-ink font-mono"
                            >
                              {m}
                            </option>
                          ))}
                        </select>

                        <VariableValue
                          value={activeRequest.url}
                          onChange={handleUrlInputChange}
                          onEnter={() => executeRequest(activeRequest)}
                          actions={variableActions}
                          label="Request URL"
                          placeholder="https://api.example.com/v1/resource or {{baseUrl}}/transactions"
                          className="flex-1 h-full px-3 bg-transparent font-mono text-[13px] text-ui-ink placeholder-ui-muted focus:outline-none min-w-0"
                        />
                      </div>

                      <button
                        type="button"
                        onClick={handleSaveRequest}
                        disabled={!isDirtyActive}
                        title={`Save changes (${MOD_KEY}S)`}
                        className="h-[36px] px-3 inline-flex items-center gap-1.5 bg-ui-elevated hover:bg-ui-hover disabled:opacity-45 disabled:cursor-not-allowed border border-ui-border rounded-[4px] text-[12px] font-medium text-ui-ink transition-colors cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <Save className="w-3.5 h-3.5 text-ui-secondary" /> Save
                      </button>

                      <button
                        type="button"
                        onClick={() => executeRequest(activeRequest)}
                        disabled={isSendingActive}
                        title={`Send HTTP Request (${MOD_KEY}${ENTER_KEY})`}
                        className="ide-cta h-[36px] px-4 inline-flex items-center gap-1.5 bg-ui-accent hover:bg-ui-accent-hover disabled:opacity-70 text-white text-[13px] font-semibold rounded-[4px] transition-colors cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <Send className="w-3.5 h-3.5" />
                        {isSendingActive ? 'Sending' : 'Send'}
                      </button>
                    </div>
                  </div>

                  {/* Resizable Split Panes: Request / Response */}
                  <div
                    ref={splitContainerRef}
                    className={`flex-1 min-h-0 flex overflow-hidden ${
                      effectiveOrientation === 'horizontal' ? 'flex-row' : 'flex-col'
                    }`}
                  >
                    <div
                      style={
                        effectiveOrientation === 'horizontal'
                          ? { width: `${splitRatio * 100}%` }
                          : { height: `${splitRatio * 100}%` }
                      }
                      className="min-w-0 min-h-0 flex flex-col overflow-hidden"
                    >
                      <RequestPane
                        request={activeRequest}
                        activeEnv={scenarioActiveEnv}
                        activeResponse={activeResponse}
                        variableActions={variableActions}
                        onChange={handleDraftChange}
                      />
                    </div>

                    {/* Split Divider with 1px visual line + 8px hit target */}
                    <div
                      role="separator"
                      aria-orientation={
                        effectiveOrientation === 'horizontal' ? 'vertical' : 'horizontal'
                      }
                      onMouseDown={startSplitResize}
                      className={`relative shrink-0 bg-ui-border group z-10 ${
                        effectiveOrientation === 'horizontal'
                          ? 'w-[1px] cursor-col-resize'
                          : 'h-[1px] cursor-row-resize'
                      }`}
                    >
                      <div
                        className={`absolute transition-colors group-hover:bg-ui-accent/50 ${
                          effectiveOrientation === 'horizontal'
                            ? 'inset-y-0 -left-[3px] w-[7px]'
                            : 'inset-x-0 -top-[3px] h-[7px]'
                        }`}
                      />
                    </div>

                    <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
                      <ResponsePane
                        response={activeResponse}
                        loading={isSendingActive}
                        onSend={sendActive}
                        onCancel={cancelActive}
                        timelineEntries={activeTimeline}
                        onClearTimeline={clearActiveTimeline}
                      />
                    </div>
                  </div>
                </>
              ) : (
                <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
                  <h2 className="text-[16px] font-semibold text-ui-ink">No active request tab</h2>
                  <p className="text-[12px] text-ui-secondary mt-1">
                    Select an endpoint from Collections or create a new request to begin.
                  </p>
                  <button
                    type="button"
                    onClick={() => handleCreateRequest(folders[0]?.id || '')}
                    className="mt-4 inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-ui-accent hover:bg-ui-accent-hover text-white text-[12px] font-semibold rounded-[4px] cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    New Request
                  </button>
                </div>
              )}
            </div>
          </>
        )}

        {activeScreen === 'environments' && (
          <div className="flex-1 min-w-0 h-full overflow-hidden">
            <EnvironmentsView
              environments={environments}
              activeEnvId={activeEnv?.id ?? ''}
              onSelectActiveEnv={selectEnvironment}
              drafts={environmentDrafts}
              onDraftChange={env => setEnvironmentDrafts(current => ({ ...current, [env.id]: env }))}
              onSaveEnvironment={handleUpdateEnvironment}
              onCreateEnvironment={handleCreateEnvironment}
              onDuplicateEnvironment={handleDuplicateEnvironment}
              onDeleteEnvironment={handleDeleteEnvironment}
            />
          </div>
        )}

        {activeScreen === 'runner' && (
          <div className="flex-1 min-w-0 h-full overflow-hidden">
            <Suspense fallback={<ScreenLoading />}>
            <TestRunnerView
              folders={folders}
              requests={requests}
              activeEnv={activeEnv}
              onOpenRequest={(reqId) => {
                handleSelectRequest(reqId);
                setActiveScreen('workbench');
              }}
              reportResult={reportResult}
            />
            </Suspense>
          </div>
        )}

        {activeScreen === 'testrail' && (
          <div className="flex-1 min-w-0 h-full overflow-hidden">
            <Suspense fallback={<ScreenLoading />}>
            <TestRailView
              folders={folders}
              requests={requests}
              activeEnv={activeEnv}
              scenarios={testScenarios}
              onChangeScenarios={(next) => {
                markChange('Update test scenarios');
                setTestScenarios(next);
              }}
              testCases={testCases}
              onChangeTestCases={(next) => {
                markChange('Update test cases');
                setTestCases(next);
              }}
              testRuns={testRuns}
              onAddTestRun={(run) => {
                markChange('Save test run');
                setTestRuns((prev) => [run, ...prev].slice(0, 30));
              }}
              onUpdateTestRun={(updated) => {
                markChange('Update test run');
                setTestRuns((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
              }}
              onDeleteTestRun={(runId) => {
                markChange('Delete test run');
                setTestRuns((prev) => prev.filter((r) => r.id !== runId));
              }}
              onOpenRequest={(reqId) => {
                handleSelectRequest(reqId);
                setActiveScreen('workbench');
              }}
              reportResult={reportResult}
            />
            </Suspense>
          </div>
        )}

        {activeScreen === 'history' && (
          <div className="flex-1 min-w-0 h-full overflow-hidden">
            <Suspense fallback={<ScreenLoading />}>
            <HistoryView
              history={history}
              folders={folders}
              requests={requests}
              onClearHistory={() => { if (history.length) { markChange("Clear history"); setHistory([]); } }}
              onOpenRequest={(reqId) => {
                if (requests.some((r) => r.id === reqId)) {
                  handleSelectRequest(reqId);
                  setActiveScreen('workbench');
                }
              }}
            />
            </Suspense>
          </div>
        )}

        {activeScreen === 'mcp' && (
          <div className="flex-1 min-w-0 h-full overflow-hidden">
            <Suspense fallback={<ScreenLoading />}>
            <McpView
              desktopSupported={isTauri()}
              status={mcpStatus}
              busy={mcpBusy}
              error={mcpError}
              selfTestResult={mcpSelfTest}
              workspaceCounts={{
                folders: folders.length,
                requests: requests.length,
                environments: environments.length,
                activeEnvName: activeEnv?.name || 'No Env',
              }}
              onToggleServer={async (enable) => {
                setMcpBusy(true);
                setMcpError(null);
                setMcpSelfTest(null);
                try {
                  const next = await invoke<McpStatus>(enable ? 'mcp_start' : 'mcp_stop');
                  setMcpStatus(next);
                } catch (err) {
                  setMcpError(String(err));
                } finally {
                  setMcpBusy(false);
                }
              }}
              onUpdateConfig={async (patch) => {
                setMcpBusy(true);
                setMcpError(null);
                try {
                  const next = await invoke<McpStatus>('mcp_update_config', { patch });
                  setMcpStatus(next);
                } catch (err) {
                  setMcpError(String(err));
                } finally {
                  setMcpBusy(false);
                }
              }}
              onRegenerateToken={async () => {
                setMcpBusy(true);
                setMcpError(null);
                try {
                  const next = await invoke<McpStatus>('mcp_regenerate_token');
                  setMcpStatus(next);
                } catch (err) {
                  setMcpError(String(err));
                } finally {
                  setMcpBusy(false);
                }
              }}
              onSelfTest={async () => {
                setMcpBusy(true);
                setMcpError(null);
                try {
                  const result = await invoke<McpSelfTestResult>('mcp_self_test');
                  setMcpSelfTest(result);
                } catch (err) {
                  setMcpError(String(err));
                  setMcpSelfTest(null);
                } finally {
                  setMcpBusy(false);
                }
              }}
              onClearLogs={async () => {
                try {
                  const next = await invoke<McpStatus>('mcp_clear_logs');
                  setMcpStatus(next);
                } catch (err) {
                  setMcpError(String(err));
                }
              }}
            />
            </Suspense>
          </div>
        )}
      </div>

      {/* Slim Bottom Status Bar */}
      {desktopError && <div role="alert" className="fixed bottom-8 right-3 z-50 rounded border border-orange-500 bg-ui-elevated p-3">
        {desktopError} <button aria-label="Dismiss" onClick={() => setDesktopError('')}>×</button>
      </div>}
      {collectionEdit && <CollectionVariablesDialog
        key={collectionEdit}
        collection={folders.find(folder => folder.id === collectionEdit)?.name ?? 'Collection'}
        profiles={profilesForCollection(collectionEdit)}
        onSave={profiles => { saveCollectionProfiles(collectionEdit, profiles); setCollectionEdit(undefined); }}
        onValidationError={detail => reportResult({ action: 'Save collection variables', ok: false, detail })}
        onClose={() => setCollectionEdit(undefined)}
      />}
      {variableEdit && <VariableEditor
        name={variableEdit.name}
        source={variableEdit.source}
        value={variableEdit.variable?.currentValue ?? variableEdit.variable?.initialValue ?? ''}
        isSecret={variableEdit.variable?.isSecret ?? /token|secret|password/i.test(variableEdit.name)}
        onSave={saveVariable}
        onClose={() => setVariableEdit(undefined)}
      />}
      {results[0] && <OperationResultDialog key={results[0].id} result={results[0]}
        onClose={() => setResults(current => current.slice(1))} />}
      {lanOpen && <LanPanel onClose={() => setLanOpen(false)} onSharingChange={setLanSharing}
        onViewerAddressChange={setViewerAddress} snapshot={viewerAddress ? sharedSnapshot : undefined}
        onSnapshot={setSharedSnapshot} reportResult={reportResult} />}
      {onlineOpen && <OnlinePanel folders={folders}
        pairings={pairings} pairingError={pairingError} refreshPairings={refreshPairings}
        clientId={onlineClientId.current} knownEditAt={knownEditAt}
        onToggleFolderSharing={sidebarActions.onToggleFolderSharing} lockedFolderIds={lockedFolderIds}
        requests={requests} onClose={() => setOnlineOpen(false)} onRead={snapshot => {
        setManualOnlineSnapshot(snapshot);
        if (!snapshot) return;
        setActiveScreen('workbench');
        if (isCompactViewport) setMobileDrawerOpen(true);
        else setSidebarOpen(true);
      }}
        invitations={invitations} invitationError={invitationError}
        connected={driveConnected} invitationSnapshots={invitationSnapshots}
        onDriveConnected={connected => {
          setDriveConnected(connected);
          if (connected) setInvitationSnapshots(current => Object.fromEntries(
            Object.entries(current).filter(([, load]) => load.status !== 'failed')));
        }}
        onRetryLoad={forgetInvitationSnapshot}
        onSyncDrive={syncOnlineWithDrive}
        onOpenWebLink={(link, snapshot) => {
          const updated = addWebSavedInvitation(link, snapshot.snapshotUpdatedBy || 'Google Drive Link');
          setInvitations(updated);
          const added = updated[0];
          if (added) {
            setInvitationSnapshots(curr => ({ ...curr, [added.id]: { status: 'ready', snapshot } }));
          }
          setActiveScreen('workbench');
          if (isCompactViewport) setMobileDrawerOpen(true);
          else setSidebarOpen(true);
        }}
        onAccept={id => {
          setInvitations(current => current.map(invitation =>
            invitation.id === id ? { ...invitation, accepted: true } : invitation));
          setActiveScreen('workbench');
          if (isCompactViewport) setMobileDrawerOpen(true);
          else setSidebarOpen(true);
        }}
        onDismiss={id => {
          setInvitations(current => current.filter(invitation => invitation.id !== id));
          forgetInvitationSnapshot(id);
        }} />}
      <DevToolsDrawer
        open={devToolsOpen}
        activeTab={devToolsTab}
        onChangeTab={setDevToolsTab}
        consoleEntries={devConsoleEntries}
        networkEntries={devNetworkEntries}
        defaultTerminalCwd={activeFolder && 'desktopPath' in activeFolder ? activeFolder.desktopPath : undefined}
        onClearConsole={() => setDevConsoleEntries([])}
        onClearNetwork={() => setDevNetworkEntries([])}
        onClose={() => setDevToolsOpen(false)}
      />

      {sharingMenuOpen && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setSharingMenuOpen(false)} />
          <div
            role="menu"
            aria-label="Sharing options"
            className="fixed bottom-[32px] left-2.5 z-50 w-[235px] rounded-[7px] border border-ui-border bg-ui-surface p-1.5 text-[12px] text-ui-ink shadow-2xl"
          >
            <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-ui-muted">
              Workspace Sharing
            </div>
            <button
              type="button"
              role="menuitem"
              disabled={!isTauri()}
              onClick={() => {
                if (!isTauri()) return;
                setSharingMenuOpen(false);
                setLanOpen(true);
              }}
              className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[5px] text-left hover:bg-ui-elevated transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <span className="inline-flex items-center gap-2">
                {lanSharing ? (
                  <Network className="w-3.5 h-3.5 text-ui-green" />
                ) : (
                  <Unplug className="w-3.5 h-3.5 text-ui-secondary" />
                )}
                <span>LAN Sharing</span>
              </span>
              <span
                className={`font-mono text-[10.5px] px-1.5 py-0.2 rounded ${
                  lanSharing ? 'bg-ui-green/15 text-ui-green' : 'bg-ui-canvas text-ui-muted'
                }`}
              >
                {!isTauri() ? 'Desktop' : lanSharing === undefined ? '—' : lanSharing ? 'ON' : 'OFF'}
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setSharingMenuOpen(false);
                setOnlineOpen(true);
              }}
              className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[5px] text-left hover:bg-ui-elevated transition-colors cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <Cloud className={`w-3.5 h-3.5 ${driveConnected ? 'text-ui-sky' : 'text-ui-secondary'}`} />
                <span>Online Sharing</span>
              </span>
              {pendingInvitations > 0 ? (
                <span className="inline-flex items-center gap-0.5 rounded bg-ui-accent/15 px-1.5 py-0.2 font-mono text-[10px] text-ui-accent">
                  <Bell className="w-2.5 h-2.5" /> {pendingInvitations}
                </span>
              ) : (
                <span className="font-mono text-[10.5px] text-ui-muted">
                  {driveConnected ? 'Drive' : 'Off'}
                </span>
              )}
            </button>
          </div>
        </>
      )}

      <footer className="h-[28px] px-2.5 bg-ui-surface border-t border-ui-border flex items-center justify-between gap-3 text-[11px] text-ui-secondary select-none shrink-0 overflow-hidden">
        <div className="flex items-center gap-2.5 min-w-0 overflow-hidden whitespace-nowrap">
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={sharingMenuOpen}
            onClick={() => setSharingMenuOpen((v) => !v)}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-[4px] px-2 py-0.5 transition-colors cursor-pointer ${
              sharingMenuOpen
                ? 'bg-ui-elevated text-ui-ink'
                : 'hover:bg-ui-elevated hover:text-ui-ink'
            }`}
            title={isTauri() ? 'LAN Sharing & Online Sharing' : 'Online Sharing'}
          >
            <Share2
              aria-hidden="true"
              className={`h-3 w-3 ${lanSharing ? 'text-ui-green' : 'text-ui-secondary'}`}
            />
            <span>Sharing</span>
            {lanSharing && <span className="w-1.5 h-1.5 rounded-full bg-ui-green" aria-hidden="true" />}
            {pendingInvitations > 0 && (
              <span className="rounded-full bg-ui-accent/20 px-1 font-mono text-[9.5px] text-ui-accent">
                {pendingInvitations}
              </span>
            )}
            <ChevronUp
              aria-hidden="true"
              className={`h-3 w-3 text-ui-muted transition-transform ${sharingMenuOpen ? 'rotate-180' : ''}`}
            />
          </button>

          <WebModeControl />
          {webMirror && !isTauri() && (
            <span
              title="Terhubung langsung ke PostDove Desktop (Web Mode Mirror)"
              className="inline-flex shrink-0 items-center gap-1.5 h-[20px] px-2 rounded-[4px] border border-ui-green/40 bg-ui-green/12 text-[11px] font-medium text-ui-green whitespace-nowrap"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-ui-green" aria-hidden="true" />
              Mirror · Desktop
            </span>
          )}

          {activeScreen === 'workbench' && !isCompactViewport && (
            <button
              type="button"
              aria-label={sidebarOpen ? 'Hide Sidebar' : 'Show Sidebar'}
              title={sidebarOpen ? 'Hide Sidebar' : 'Show Sidebar'}
              onClick={() => setSidebarOpen((s) => !s)}
              className="inline-flex h-[20px] w-[22px] items-center justify-center rounded-[4px] hover:bg-ui-elevated hover:text-ui-ink transition-colors cursor-pointer"
            >
              <PanelLeft className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={() => setActiveScreen('environments')}
            title={`${envLabelTitle} · Manage Environments`}
            className="inline-flex items-center gap-1.5 rounded-[4px] px-1.5 py-0.5 hover:bg-ui-elevated hover:text-ui-ink transition-colors cursor-pointer"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-ui-green shrink-0" aria-hidden="true" />
            <span className="truncate max-w-[130px]">{activeEnv?.name || 'No Env'}{activeProfileName ? ` · ${activeProfileName}` : ''}</span>
          </button>

          <span className="hidden md:inline truncate font-mono text-[10.5px] text-ui-muted tabular-nums">
            {requests.length} req · {folders.filter(folder => !folder.desktopParent).length} col
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0 font-mono text-[10.5px] text-ui-secondary whitespace-nowrap">
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            title={`Command Palette (${MOD_KEY}K) · Send (${MOD_KEY}${ENTER_KEY}) · Save (${MOD_KEY}S)`}
            className="inline-flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 hover:bg-ui-elevated hover:text-ui-ink transition-colors cursor-pointer"
          >
            <Search className="w-3 h-3 text-ui-muted" />
            <span className="hidden sm:inline">Search</span>
          </button>

          <button
            type="button"
            onClick={() => setCookiesOpen(true)}
            title="Manage Cookies"
            className="inline-flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 hover:bg-ui-elevated hover:text-ui-ink transition-colors cursor-pointer"
          >
            <Cookie className="w-3 h-3 text-ui-amber" />
            <span>Cookies</span>
            {cookies.length > 0 && (
              <span className="text-[10px] text-ui-muted tabular-nums">({cookies.length})</span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setDevToolsOpen((v) => !v)}
            title="Toggle Dev Tools (Console, Network, Performance)"
            className={`inline-flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 transition-colors cursor-pointer ${
              devToolsOpen
                ? 'bg-ui-elevated text-ui-ink'
                : 'hover:bg-ui-elevated hover:text-ui-ink'
            }`}
          >
            {devToolsOpen ? (
              <Terminal className="w-3 h-3 text-ui-accent" />
            ) : (
              <Wrench className="w-3 h-3 text-ui-secondary" />
            )}
            <span>Dev Tools</span>
            {devConsoleEntries.some((e) => e.level === 'error') && (
              <span className="w-1.5 h-1.5 rounded-full bg-ui-danger" aria-hidden="true" />
            )}
          </button>

          {updateControl && (
            <span className="inline-flex items-center border-l border-ui-border pl-1.5">
              {updateControl}
            </span>
          )}
        </div>
      </footer>

      {/* Floating Overlays */}
      <dialog
        ref={settingsDialog}
        aria-labelledby="settings-title"
        onClose={() => setSettingsOpen(false)}
        className="appearance-dialog m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-xl overflow-y-auto rounded-lg border border-ui-border bg-ui-surface p-5 text-ui-ink ide-shadow backdrop:bg-black/65"
      >
        <h2 id="settings-title" className="text-base font-semibold">Settings</h2>
        <fieldset className="mt-4">
          <legend className="text-sm font-medium">Color mode</legend>
          <div className="mt-2 inline-grid grid-cols-2 gap-1 rounded-md border border-ui-border bg-ui-canvas p-1">
            {COLOR_MODES.map(({ value, label }) => (
              <label key={value} className="appearance-choice flex cursor-pointer items-center gap-2 rounded px-3 py-1.5 hover:bg-ui-hover has-checked:bg-ui-elevated has-focus-visible:outline-2 has-focus-visible:outline-ui-accent">
                <input type="radio" name="color-mode" value={value} checked={appearance.mode === value}
                  onChange={() => setAppearance(current => ({ ...current, mode: value }))}
                  className="accent-ui-accent" />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset className="mt-4">
          <legend className="text-sm font-medium">Style</legend>
          <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {STYLES.map(({ value, label }) => (
              <label key={value} className="appearance-choice cursor-pointer rounded-md border border-ui-border bg-ui-canvas p-2 hover:bg-ui-hover has-checked:border-ui-accent has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ui-accent">
                <span className="theme-preview" data-mode={appearance.mode} data-style={value} aria-hidden="true">
                  <span className="theme-preview-sidebar" />
                  <span className="theme-preview-editor"><i /><i /><i /></span>
                </span>
                <span className="mt-2 flex items-center justify-between gap-1 text-[12px] font-medium">
                  {label}
                  <input
                    type="radio"
                    name="appearance-style"
                    value={value}
                    checked={appearance.style === value}
                    onChange={() => setAppearance(current => ({ ...current, style: value }))}
                    className="shrink-0 accent-ui-accent"
                  />
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <form method="dialog" className="mt-5 flex justify-end">
          <button className="cursor-pointer rounded border border-ui-border bg-ui-elevated px-3 py-1.5 font-medium hover:bg-ui-hover focus-visible:outline-ui-accent">
            Done
          </button>
        </form>
      </dialog>
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        requests={requests}
        environments={environments}
        activeEnvId={activeEnv?.id ?? ''}
        onSelectRequest={sidebarActions.onSelectRequest}
        onSelectEnv={selectEnvironment}
        onNavigate={setActiveScreen}
        onNewRequest={() => handleCreateRequest(folders[0]?.id || '')}
        onToggleSplit={() =>
          setSplitOrientation((o) => (o === 'horizontal' ? 'vertical' : 'horizontal'))
        }
        onOpenImportCurl={sidebarActions.onOpenImportCurl}
        onImportPostman={importCollection}
      />

      <ImportCurlModal
        open={importCurlOpen}
        onClose={() => setImportCurlOpen(false)}
        onImport={handleImportCurl}
      />

      <CookieManagerModal
        open={cookiesOpen}
        cookies={cookies}
        autoCookies={autoCookies}
        defaultDomain={(() => {
          const urlStr = activeRequest?.url?.trim() || '';
          try {
            return urlStr.startsWith('http') ? new URL(urlStr).hostname : '';
          } catch {
            return '';
          }
        })()}
        onChangeCookies={(next) => {
          markChange('Update cookies');
          setCookies(next);
        }}
        onToggleAutoCookies={(enabled) => {
          markChange('Toggle auto cookies');
          setAutoCookies(enabled);
        }}
        onClose={() => setCookiesOpen(false)}
      />
    </div>
  );
}
