import { invoke, isTauri } from '@tauri-apps/api/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Cloud, Check, CheckCircle2, ChevronDown, ChevronRight, Copy, Folder, FolderOpen, RefreshCw, AlertTriangle, X } from 'lucide-react';
import type { ApiRequest, CollectionFolder, HttpMethod } from '../types/api';
import { METHOD_STYLES, MethodBadge } from './MethodBadge';
import type { SharedSnapshot } from './LanPanel';
import { parseOnlineConflict, type OnlineConflictPayload } from '../utils/onlineConflict';
import {
  getWebProfile,
  isWebDriveConnected,
  webDisconnectPairing,
  webFirebaseAccept,
  webFirebaseDismiss,
  webReadSharedSnapshot,
  webShareEnabled,
} from '../webDrive';

const actionStyle = 'cursor-pointer rounded border border-ui-border bg-ui-elevated px-3 py-1.5 hover:bg-ui-hover disabled:cursor-not-allowed disabled:opacity-50';
const primaryStyle = 'cursor-pointer rounded border border-transparent bg-ui-accent px-3 py-1.5 font-medium text-ui-on-accent hover:bg-ui-accent-hover disabled:cursor-not-allowed disabled:opacity-50';
const inputStyle = 'min-w-0 rounded border border-ui-border bg-ui-canvas px-2 py-1.5 text-ui-ink';

interface GoogleProfile {
  sub: string;
  name?: string | null;
  email: string;
}

export interface OnlinePairing {
  email: string;
  folderIds: string[];
  fileId?: string;
}

export interface OnlineInvitation {
  id: string;
  sender: string;
  link: string;
  accepted: boolean;
}

export type InvitationSnapshot =
  | { status: 'loading' }
  | { status: 'ready'; snapshot: SharedSnapshot }
  | { status: 'failed'; error: string };

export function OnlinePanel({
  folders, onClose, onRead, invitations, invitationError, onAccept, onDismiss,
  connected, onDriveConnected, invitationSnapshots, onRetryLoad, onSyncDrive,
  onOpenWebLink, onToggleFolderSharing, lockedFolderIds, pairings, pairingError, refreshPairings, requests, clientId, knownEditAt,
}: {
  folders: CollectionFolder[];
  onClose: () => void;
  onRead: (snapshot: SharedSnapshot | undefined) => void;
  invitations: OnlineInvitation[];
  invitationError: string;
  onAccept: (id: string) => void;
  onDismiss: (id: string) => void;
  connected: boolean;
  onDriveConnected: (connected: boolean) => void;
  invitationSnapshots: Record<string, InvitationSnapshot>;
  onRetryLoad: (id: string) => void;
  onSyncDrive: () => Promise<void>;
  onOpenWebLink?: (link: string, snapshot: SharedSnapshot) => void;
  onToggleFolderSharing?: (folder: CollectionFolder) => void;
  lockedFolderIds?: Set<string>;
  pairings: OnlinePairing[];
  pairingError: string;
  refreshPairings: () => Promise<void>;
  requests: ApiRequest[];
  clientId: string;
  knownEditAt: Record<string, number>;
}) {
  const [profile, setProfile] = useState<GoogleProfile | null>(null);
  const [pickerConfigured, setPickerConfigured] = useState(false);
  const [syncState, setSyncState] = useState<'syncing' | 'synced' | 'disconnected'>(
    connected ? 'syncing' : 'disconnected'
  );
  const [recipient, setRecipient] = useState('');
  const [openLink, setOpenLink] = useState('');
  const [view, setView] = useState<'invitations' | 'share'>('invitations');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const options = useRef<HTMLDetailsElement>(null);
  const didAutoSync = useRef(false);
  const [disconnect, setDisconnect] = useState<string>();
  const [copiedEmail, setCopiedEmail] = useState<string | null>(null);
  const [pendingConflict, setPendingConflict] = useState<{
    recipientEmail: string;
    folderIds: string[];
    conflict: OnlineConflictPayload;
  } | null>(null);
  const [connCheckBusy, setConnCheckBusy] = useState(false);

  async function testDriveConnection() {
    if (connCheckBusy) return;
    setConnCheckBusy(true);
    setError('');
    setStatus('');
    try {
      if (isTauri()) {
        const res = await invoke<{
          ok: boolean;
          driveConnected: boolean;
          firebaseConnected: boolean;
          email?: string | null;
          latencyMs: number;
          detail: string;
        }>('drive_test_connection');
        onDriveConnected(res.driveConnected);
        setSyncState(res.ok ? 'synced' : 'disconnected');
        if (res.ok) setStatus(res.detail);
        else setError(res.detail);
      } else {
        const ok = isWebDriveConnected();
        onDriveConnected(ok);
        setSyncState(ok ? 'synced' : 'disconnected');
        if (ok) setStatus('Web Google Drive session active.');
        else setError('Web Google Drive session is not connected.');
      }
    } catch (err) {
      setSyncState('disconnected');
      setError(String(err));
    } finally {
      setConnCheckBusy(false);
    }
  }
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const enabledFolderIds = useMemo(
    () => folders.filter(folder => folder.lanShared).map(folder => folder.id),
    [folders],
  );
  const [selectedShareIds, setSelectedShareIds] = useState<Set<string>>(() => new Set(enabledFolderIds));

  useEffect(() => {
    const enabledSetNow = new Set(enabledFolderIds);
    setSelectedShareIds(prev => {
      const next = new Set<string>();
      for (const id of prev) {
        if (enabledSetNow.has(id)) next.add(id);
      }
      return next;
    });
  }, [enabledFolderIds]);

  const { childrenByParent, rootFolders, parentFolderIds, requestCountByFolder, requestsByFolder, enabledSet } = useMemo(() => {
    const byId = new Map(folders.map(folder => [folder.id, folder]));
    const enabled = new Set(
      folders
        .filter(folder => Boolean(folder.lanShared) || Boolean(lockedFolderIds?.has(folder.id)))
        .map(folder => folder.id),
    );
    const visibleIds = new Set<string>(enabled);
    for (const id of enabled) {
      let cur = byId.get(id)?.desktopParent;
      const guard = new Set<string>([id]);
      while (cur && !guard.has(cur) && byId.has(cur)) {
        guard.add(cur);
        visibleIds.add(cur);
        cur = byId.get(cur)?.desktopParent;
      }
    }

    const children = new Map<string, CollectionFolder[]>();
    const roots: CollectionFolder[] = [];

    for (const folder of folders) {
      if (!visibleIds.has(folder.id)) continue;
      const parentId = folder.desktopParent;
      if (parentId && parentId !== folder.id && visibleIds.has(parentId)) {
        const list = children.get(parentId);
        if (list) list.push(folder);
        else children.set(parentId, [folder]);
      } else {
        roots.push(folder);
      }
    }

    const reqCounts = new Map<string, number>();
    const reqsByFolder = new Map<string, ApiRequest[]>();
    for (const req of requests) {
      if (!visibleIds.has(req.folderId)) continue;
      reqCounts.set(req.folderId, (reqCounts.get(req.folderId) ?? 0) + 1);
      const list = reqsByFolder.get(req.folderId);
      if (list) list.push(req);
      else reqsByFolder.set(req.folderId, [req]);
    }

    const parentsWithContents = new Set<string>(children.keys());
    for (const [folderId, list] of reqsByFolder.entries()) {
      if (list.length > 0 && visibleIds.has(folderId)) parentsWithContents.add(folderId);
    }

    return {
      childrenByParent: children,
      rootFolders: roots,
      parentFolderIds: Array.from(parentsWithContents),
      requestCountByFolder: reqCounts,
      requestsByFolder: reqsByFolder,
      enabledSet: enabled,
    };
  }, [folders, requests, lockedFolderIds]);

  function toggleCollapse(folderId: string) {
    setCollapsedIds(prev => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }

  function collectEnabledSubtree(folderId: string, seen = new Set<string>()): string[] {
    if (seen.has(folderId)) return [];
    seen.add(folderId);
    const ids: string[] = [];
    if (enabledSet.has(folderId) && folders.some(f => f.id === folderId && f.lanShared)) {
      ids.push(folderId);
    }
    for (const child of childrenByParent.get(folderId) ?? []) {
      ids.push(...collectEnabledSubtree(child.id, seen));
    }
    return ids;
  }

  function toggleShareSelection(folderId: string) {
    const subtree = collectEnabledSubtree(folderId);
    if (!subtree.length) return;
    setSelectedShareIds(prev => {
      const next = new Set(prev);
      const allSelected = subtree.every(id => next.has(id));
      for (const id of subtree) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }

  function renderFolderNode(folder: CollectionFolder, depth: number, visited: Set<string>) {
    if (visited.has(folder.id)) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(folder.id);

    const children = childrenByParent.get(folder.id) ?? [];
    const folderRequests = requestsByFolder.get(folder.id) ?? [];
    const hasSubfolders = children.length > 0;
    const hasChildren = hasSubfolders || folderRequests.length > 0;
    const isCollapsed = collapsedIds.has(folder.id);
    const locked = Boolean(lockedFolderIds?.has(folder.id));
    const isEnabled = enabledSet.has(folder.id);
    const canSelect = Boolean(folder.lanShared);
    const isSelected = canSelect && selectedShareIds.has(folder.id);
    const subtreeIds = hasSubfolders ? collectEnabledSubtree(folder.id) : [];
    const selectedSubtreeCount = subtreeIds.filter(id => id !== folder.id && selectedShareIds.has(id)).length;
    const indeterminate = canSelect && !isSelected && selectedSubtreeCount > 0;
    const reqCount = requestCountByFolder.get(folder.id) ?? 0;

    return (
      <li key={folder.id} role="treeitem" aria-expanded={hasChildren ? !isCollapsed : undefined}>
        <div
          className={`flex min-w-0 items-center gap-1.5 rounded px-2 py-1.5 text-[12.5px] transition-colors ${
            isSelected ? 'bg-ui-green/10 hover:bg-ui-green/15' : locked ? 'bg-ui-green/8' : isEnabled ? 'hover:bg-ui-hover/70' : 'opacity-75 hover:bg-ui-hover/70'
          }`}
        >
          {hasChildren ? (
            <button
              type="button"
              onClick={() => toggleCollapse(folder.id)}
              aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${folder.name}`}
              aria-expanded={!isCollapsed}
              className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-ui-muted hover:bg-ui-hover hover:text-ui-ink"
            >
              {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
            </button>
          ) : (
            <span className="w-5 shrink-0" aria-hidden="true" />
          )}

          {canSelect ? (
            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                ref={el => {
                  if (el) el.indeterminate = indeterminate;
                }}
                checked={isSelected}
                disabled={!!busy}
                onChange={() => toggleShareSelection(folder.id)}
                className="ide-checkbox"
              />
              {hasChildren && !isCollapsed ? (
                <FolderOpen size={14} className={isSelected ? 'shrink-0 text-ui-green' : 'shrink-0 text-ui-secondary'} aria-hidden="true" />
              ) : (
                <Folder size={14} className={isSelected ? 'shrink-0 text-ui-green' : 'shrink-0 text-ui-secondary'} aria-hidden="true" />
              )}
              <span className={`truncate ${depth === 0 ? 'font-medium text-ui-ink' : 'text-ui-ink/90'}`} title={folder.name}>
                {folder.name}
              </span>
            </label>
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {hasChildren && !isCollapsed ? (
                <FolderOpen size={14} className={isEnabled ? 'shrink-0 text-ui-green' : 'shrink-0 text-ui-secondary'} aria-hidden="true" />
              ) : (
                <Folder size={14} className={isEnabled ? 'shrink-0 text-ui-green' : 'shrink-0 text-ui-secondary'} aria-hidden="true" />
              )}
              <span className={`truncate ${depth === 0 ? 'font-medium text-ui-ink' : 'text-ui-ink/90'}`} title={folder.name}>
                {folder.name}
              </span>
            </div>
          )}

          <span className="flex shrink-0 items-center gap-2">
            {reqCount > 0 && (
              <span className="font-mono text-[10.5px] text-ui-muted tabular-nums">
                {reqCount} req
              </span>
            )}
            {locked && (
              <span className="rounded border border-ui-green/35 bg-ui-green/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-ui-green">
                Paired
              </span>
            )}
          </span>
        </div>

        {hasChildren && !isCollapsed && (
          <ul role="group" className="ml-[17px] mt-0.5 space-y-0.5 border-l border-ui-border/80 pl-3">
            {children.map(child => renderFolderNode(child, depth + 1, nextVisited))}
            {folderRequests.map(req => {
              const method = req.method.toUpperCase() as HttpMethod;
              return (
                <li
                  key={req.id}
                  className="flex min-w-0 items-center gap-2 rounded px-2 py-1 text-[12px] text-ui-secondary"
                >
                  {Object.hasOwn(METHOD_STYLES, method) ? (
                    <MethodBadge method={method} compact />
                  ) : (
                    <span className="font-mono text-[10px]">{req.method}</span>
                  )}
                  <span className="min-w-0 flex-1 truncate" title={req.name}>
                    {req.name}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </li>
    );
  }

  async function syncWithDrive() {
    setSyncState('syncing');
    setBusy('Syncing with Google Drive…');
    setError('');
    setStatus('');
    try {
      await onSyncDrive();
      const nextProfile = isTauri()
        ? await invoke<GoogleProfile | null>('google_profile').catch(() => null)
        : getWebProfile();
      if (nextProfile) setProfile(nextProfile);
      setSyncState('synced');
      setStatus('Synced with Google Drive.');
    } catch (err) {
      setSyncState('disconnected');
      setError(String(err));
    } finally {
      setBusy('');
    }
  }

  useEffect(() => {
    dialog.current?.showModal();
    let active = true;
    Promise.all([
      isTauri() ? invoke<GoogleProfile | null>('google_profile') : Promise.resolve(getWebProfile()),
      isTauri() ? invoke<boolean>('drive_picker_configured') : Promise.resolve(false),
    ])
      .then(([next, picker]) => {
        if (!active) return;
        setProfile(next);
        setPickerConfigured(picker);
      })
      .catch(err => { if (active) setError(String(err)); });

    if (!didAutoSync.current) {
      didAutoSync.current = true;
      void syncWithDrive();
    }
    return () => { active = false; };
  }, []);

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label);
    setError('');
    setStatus('');
    try {
      await action();
    } catch (error) {
      setError(String(error));
      if (connected) {
        const stillConnected = isTauri()
          ? await invoke<boolean>('google_drive_connected').catch(() => undefined)
          : isWebDriveConnected();
        if (stillConnected === false) {
          onDriveConnected(false);
          setSyncState('disconnected');
        }
      }
    } finally {
      setBusy('');
    }
  }

  function showSnapshot(snapshot: SharedSnapshot) {
    onRead(snapshot);
    onClose();
  }

  function openFolder(link: string) {
    if (!connected) {
      setStatus('Connect Google Drive to open this folder.');
      return;
    }
    void run('Opening shared folder…', async () => {
      try {
        const snapshot = isTauri()
          ? await invoke<SharedSnapshot>('drive_read', { link })
          : await webReadSharedSnapshot(link);
        if (!isTauri() && onOpenWebLink) {
          onOpenWebLink(link, snapshot);
          onClose();
          return;
        }
        showSnapshot(snapshot);
      } catch (error) {
        setOpenLink(link);
        if (options.current) options.current.open = true;
        throw error;
      }
    });
  }

  // Whose collections the selection tree was loaded for (via a pairing's "Select").
  const [selectionFor, setSelectionFor] = useState<string | null>(null);

  /** Folder ids to publish for `email`: an explicit list, else the selection tree. */
  function share(email: string, force = false, folderIds?: string[]) {
    const chosenIds = new Set((folderIds ?? Array.from(selectedShareIds)).filter(id => enabledSet.has(id)));
    if (busy || pairingError || !connected || !chosenIds.size || !email.trim()) return;
    setPendingConflict(null);
    void run(force ? 'Overwriting remote changes…' : 'Publishing and sending invitation…', async () => {
      try {
        const payload = {
          email,
          workspace: {
            folders: folders.filter(folder => chosenIds.has(folder.id)),
            requests: requests.filter(request => chosenIds.has(request.folderId)),
          },
          force,
          clientId,
          knownEditAt,
        };
        const notificationError = isTauri()
          ? await invoke<string | null>('drive_share_enabled', payload)
          : await webShareEnabled(payload);
        if (notificationError) {
          setStatus(force ? 'Overwrote remote changes and updated Google Drive access.' : 'Editor access was granted. Send the invitation again to retry the notification.');
          setError(notificationError);
        } else {
          setRecipient('');
          setStatus(
            force
              ? 'Overwrote remote changes and updated shared collections.'
              : isTauri()
                ? 'Enabled collections shared. Invitation available in PostDove.'
                : 'Shared on Google Drive! Use "Copy link" below so the recipient can open it directly.'
          );
        }
      } catch (err) {
        const conflict = parseOnlineConflict(err);
        if (conflict) {
          setPendingConflict({ recipientEmail: email, folderIds: [...chosenIds], conflict });
          return;
        }
        throw err;
      } finally {
        await refreshPairings();
      }
    });
  }

  const pending = invitations.filter(invitation => !invitation.accepted).length;

  const allParentsCollapsed = parentFolderIds.length > 0 && parentFolderIds.every(id => collapsedIds.has(id));

  return (
    <dialog ref={dialog} aria-labelledby="online-title" onClose={onClose}
      className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-[640px] overflow-auto rounded-2xl border border-ui-border bg-ui-surface p-5 text-[13px] text-ui-ink ide-shadow">
      <header className="flex items-center justify-between gap-2">
        <h2 id="online-title" className="flex items-center gap-2.5 text-[15px] font-semibold">
          <span className="grid h-8 w-8 place-items-center rounded-[9px] bg-ui-accent/15 text-ui-accent"><Cloud size={17} aria-hidden="true" /></span>
          Online Sharing
        </h2>
        <button type="button" className="cursor-pointer rounded p-1 hover:bg-ui-hover" aria-label="Close Online Sharing" onClick={onClose}><X size={16} /></button>
      </header>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[12px]">
        {profile && <span className="min-w-0 break-all text-ui-secondary">{profile.email}</span>}
        <div className="flex items-center gap-2 ml-auto">
          <button
            type="button"
            disabled={!!busy || connCheckBusy}
            onClick={() => void testDriveConnection()}
            title="Test live Google Drive & Firebase connection"
            className="cursor-pointer rounded border border-ui-border bg-ui-elevated px-2 py-0.5 text-[11px] font-medium text-ui-ink hover:bg-ui-hover disabled:opacity-50"
          >
            {connCheckBusy ? 'Testing…' : 'Test Connection'}
          </button>
          {syncState === 'syncing' ? (
            <span className="inline-flex items-center gap-1.5 rounded border border-ui-border bg-ui-elevated px-2 py-0.5 text-[11px] text-ui-secondary">
              <RefreshCw size={12} className="animate-spin text-ui-accent" aria-hidden="true" />
              Syncing…
            </span>
          ) : connected && syncState === 'synced' ? (
            <span className="inline-flex items-center gap-1.5 rounded border border-ui-green/35 bg-ui-green/12 px-2 py-0.5 text-[11px] font-medium text-ui-green">
              <CheckCircle2 size={12} aria-hidden="true" />
              Drive Synced
            </span>
          ) : (
            <div className="inline-flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded border border-ui-danger/35 bg-ui-danger/10 px-2 py-0.5 text-[11px] font-medium text-ui-danger">
                Disconnected
              </span>
              <button
                type="button"
                disabled={!!busy}
                className={primaryStyle}
                onClick={() => void syncWithDrive()}
              >
                Reconnect
              </button>
            </div>
          )}
        </div>
      </div>

      <nav aria-label="Online Sharing views" className="mt-4 flex gap-1 border-b border-ui-border">
        {(['invitations', 'share'] as const).map(next => (
          <button type="button" key={next} aria-pressed={view === next} disabled={!!busy}
            className="cursor-pointer border-b-2 border-transparent px-3 py-2 text-ui-secondary hover:text-ui-ink aria-pressed:border-ui-accent aria-pressed:font-semibold aria-pressed:text-ui-ink"
            onClick={() => {
              setView(next);
              setDisconnect(undefined);
              setStatus('');
              setError('');
            }}>
            {next === 'invitations' ? `Invitations${pending ? ` (${pending})` : ''}` : 'Share collections'}
          </button>
        ))}
      </nav>

      {view === 'invitations' ? <section aria-label="Invitations" className="space-y-3 pt-3">
        {invitationError && <p className="text-ui-error-text" role="status">{invitationError}</p>}
        {!invitationError && !invitations.length && <p className="py-2 text-ui-secondary">No invitations yet.</p>}
        {invitations.map(invitation => {
          const load = invitationSnapshots[invitation.id];
          const accessIdx = load?.status === 'failed' ? load.error.indexOf('DRIVE_FILE_ACCESS:') : -1;
          const needsFileAccess = accessIdx !== -1;
          return (
            <div key={invitation.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-ui-border bg-ui-elevated p-3">
              <div className="min-w-[9rem] flex-1">
                <span className="block break-all">{invitation.sender}</span>
                <span className="text-[11px] text-ui-secondary">{invitation.accepted ? 'Accepted' : 'Pending'}</span>
              </div>
              {!invitation.accepted && <button type="button" className={primaryStyle} disabled={!!busy}
                onClick={() => void run('Accepting invitation…', async () => {
                  if (isTauri()) {
                    await invoke('firebase_accept', { id: invitation.id });
                  } else {
                    await webFirebaseAccept(invitation.id);
                  }
                  onAccept(invitation.id);
                  setStatus('Invitation accepted. Loading shared collection…');
                })}>Accept</button>}
              <button type="button" className="cursor-pointer rounded px-2 py-1.5 text-ui-secondary hover:text-ui-ink disabled:opacity-50" disabled={!!busy}
                onClick={() => void run(invitation.accepted ? 'Removing invitation…' : 'Declining invitation…', async () => {
                  if (isTauri()) {
                    await invoke('firebase_dismiss', { id: invitation.id });
                  } else {
                    await webFirebaseDismiss(invitation.id);
                  }
                  onDismiss(invitation.id);
                })}>{invitation.accepted ? 'Remove' : 'Decline'}</button>
              {invitation.accepted && (load?.status === 'loading' || !load) && (
                <p role="status" className="w-full text-[11px] text-ui-secondary">Loading collection…</p>
              )}
              {invitation.accepted && load?.status === 'ready' && <p className="inline-flex w-full items-center gap-1.5 text-[12px] font-medium text-ui-green"><CheckCircle2 size={13} aria-hidden="true" /> Opened automatically · available in Collections.</p>}
              {invitation.accepted && load?.status === 'failed' && <div className="w-full space-y-1 text-[11px]">
                <p className="text-ui-error-text">
                  {needsFileAccess
                    ? 'Waiting for the owner to sync this shared collection in PostDove. Click Retry loading once synced.'
                    : load.error}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={actionStyle} disabled={!!busy} onClick={() => onRetryLoad(invitation.id)}>Retry loading</button>
                  <button type="button" className={actionStyle} onClick={() => {
                    setOpenLink(invitation.link);
                    if (options.current) options.current.open = true;
                  }}>Other ways to open</button>
                </div>
              </div>}
            </div>
          );
        })}
        <details ref={options} open={!isTauri() || undefined} className="text-ui-secondary">
          <summary className="cursor-pointer py-1 text-[12px]">
            {isTauri() ? 'Open another way' : 'Open shared Google Drive link'}
          </summary>
          <div className="mt-2 space-y-2">
            <label className="grid gap-1">Drive link or invitation
              <input className={inputStyle} placeholder="https://drive.google.com/file/d/..." value={openLink} disabled={!!busy} onChange={event => setOpenLink(event.target.value)} />
            </label>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={actionStyle} disabled={!!busy || !connected || !openLink.trim()}
                onClick={() => openFolder(openLink)}>Open link</button>
              <button type="button" className={actionStyle} disabled={!!busy || !openLink.trim()}
                onClick={() => {
                  if (isTauri()) {
                    void run('Opening Google Drive…', () => invoke('drive_open_in_browser', { link: openLink }));
                  } else {
                    window.open(openLink, '_blank', 'noopener,noreferrer');
                  }
                }}>Open in Drive</button>
              {isTauri() && (
                <button type="button" className={actionStyle} disabled={!!busy}
                  onClick={() => void run('Opening a JSON snapshot…', async () => {
                    const snapshot = await invoke<SharedSnapshot | null>('drive_import');
                    if (snapshot) showSnapshot(snapshot);
                  })}>Import JSON</button>
              )}
              {isTauri() && pickerConfigured && <button type="button" className={actionStyle} disabled={!!busy || !connected}
                onClick={() => void run('Waiting for Google Picker…', async () => {
                  const snapshot = await invoke<SharedSnapshot | null>('drive_pick');
                  if (snapshot) showSnapshot(snapshot);
                })}>Google Picker</button>}
            </div>
          </div>
        </details>
      </section> : <section aria-label="Share collections" className="space-y-3 pt-3">
        <form className="grid gap-3" onSubmit={event => {
          event.preventDefault();
          share(recipient);
        }}>
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-ui-secondary">
                {enabledFolderIds.length
                  ? `${selectedShareIds.size} of ${enabledFolderIds.length} enabled ${enabledFolderIds.length === 1 ? 'collection or folder' : 'collections or folders'} selected to share:`
                  : 'No collections enabled for sharing. Enable the green share icon on a collection in the left sidebar first.'}
              </p>
              <div className="flex items-center gap-3">
                {enabledFolderIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedShareIds(
                        selectedShareIds.size === enabledFolderIds.length
                          ? new Set()
                          : new Set(enabledFolderIds),
                      )
                    }
                    className="cursor-pointer text-[11.5px] text-ui-accent hover:underline"
                  >
                    {selectedShareIds.size === enabledFolderIds.length ? 'Clear selection' : 'Select all'}
                  </button>
                )}
                {parentFolderIds.length > 0 && rootFolders.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setCollapsedIds(allParentsCollapsed ? new Set() : new Set(parentFolderIds))}
                    className="cursor-pointer text-[11.5px] text-ui-secondary hover:text-ui-ink"
                  >
                    {allParentsCollapsed ? 'Expand all' : 'Collapse all'}
                  </button>
                )}
              </div>
            </div>
            {rootFolders.length > 0 && (
              <div className="max-h-[42vh] min-h-[120px] overflow-y-auto overflow-x-hidden rounded-md border border-ui-border bg-ui-canvas/70 p-2">
                <ul role="tree" aria-label="Enabled collections and folders" className="space-y-0.5">
                  {rootFolders.map(folder => renderFolderNode(folder, 0, new Set()))}
                </ul>
              </div>
            )}
          </div>
          <div className="grid gap-2.5 sm:grid-cols-[1fr_auto] sm:items-end">
            <label className="grid gap-1">Recipient’s Google email
              <input type="email" required className={inputStyle} value={recipient} disabled={!!busy}
                onChange={event => {
                  setRecipient(event.target.value);
                  if (event.target.value.trim().toLowerCase() !== selectionFor?.toLowerCase()) setSelectionFor(null);
                }} />
            </label>
            <button className={primaryStyle}
              disabled={!!busy || !!pairingError || !connected || !selectedShareIds.size || !recipient.trim()}>
              Send invitation
            </button>
          </div>
        </form>
        {pairingError && <p className="text-ui-error-text" role="alert">{pairingError}</p>}
        {pairings.length > 0 && <div className="space-y-2 border-t border-ui-border pt-3">
          <h3 className="font-semibold">Online pairings</h3>
          {pairings.map(pairing => {
            const folderById = new Map(folders.map(f => [f.id, f]));
            const sharedNames = pairing.folderIds.map(id => folderById.get(id)?.name ?? id);
            return (
            <div key={pairing.email} className="space-y-2 rounded border border-ui-border p-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-all font-medium">{pairing.email}</span>
                {disconnect !== pairing.email && <div className="flex flex-wrap gap-2">
                  {pairing.fileId && (
                    <button
                      type="button"
                      className={actionStyle + ' inline-flex items-center gap-1'}
                      disabled={!!busy}
                      title="Copy Google Drive share link for PostDove Web or direct open"
                      onClick={() => {
                        const shareUrl = `https://drive.google.com/file/d/${pairing.fileId}/view`;
                        void navigator.clipboard.writeText(shareUrl).then(() => {
                          setCopiedEmail(pairing.email);
                          setStatus(`Copied share link for ${pairing.email}.`);
                          window.setTimeout(() => setCopiedEmail(c => (c === pairing.email ? null : c)), 2000);
                        }).catch(() => {});
                      }}
                    >
                      {copiedEmail === pairing.email ? <Check size={12} className="text-ui-green" /> : <Copy size={12} />}
                      <span>{copiedEmail === pairing.email ? 'Copied' : 'Copy link'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={actionStyle}
                    disabled={!!busy}
                    title="Load this user's shared collections into selection above"
                    onClick={() => {
                      const validIds = pairing.folderIds.filter(id => enabledSet.has(id));
                      setSelectedShareIds(new Set(validIds));
                      setRecipient(pairing.email);
                      setSelectionFor(pairing.email);
                    }}
                  >
                    Select
                  </button>
                  <button type="button" className={actionStyle}
                    disabled={!!busy || !!pairingError || !connected}
                    title={selectionFor === pairing.email
                      ? 'Share the collections selected above with this user'
                      : 'Refresh the collections this user already has (use Select to change which ones)'}
                    onClick={() => share(
                      pairing.email,
                      false,
                      // Only use the tree when it was loaded for this user; otherwise
                      // refresh exactly what they already have, never someone else's picks.
                      selectionFor === pairing.email ? undefined : pairing.folderIds,
                    )}>Update collections</button>
                  <button type="button" className={actionStyle} disabled={!!busy || !connected}
                    onClick={() => setDisconnect(pairing.email)}>Disconnect</button>
                </div>}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="text-ui-secondary">Shared collections ({sharedNames.length}):</span>
                {sharedNames.length > 0 ? sharedNames.map((name, idx) => (
                  <span
                    key={`${pairing.email}-${pairing.folderIds[idx]}`}
                    className="inline-flex items-center gap-1 rounded border border-ui-green/35 bg-ui-green/10 px-1.5 py-0.5 text-ui-ink"
                  >
                    <Folder size={10} className="text-ui-green" aria-hidden="true" />
                    <span>{name}</span>
                  </span>
                )) : (
                  <span className="text-ui-muted italic">None</span>
                )}
              </div>
              {disconnect === pairing.email && <div role="group" aria-label="Confirm disconnect" className="space-y-2">
                <p className="text-ui-secondary">Remove this recipient’s access to the shared collections?</p>
                <div className="flex gap-2">
                  <button type="button" className={actionStyle} disabled={!!busy} onClick={() => setDisconnect(undefined)}>Cancel</button>
                  <button type="button" className={primaryStyle} disabled={!!busy || !connected}
                    onClick={() => void run('Disconnecting online pairing…', async () => {
                      try {
                        if (isTauri()) {
                          await invoke('drive_disconnect_pairing', { email: pairing.email });
                        } else {
                          await webDisconnectPairing(pairing.email);
                        }
                        setDisconnect(undefined);
                        setStatus('Online pairing disconnected.');
                      } finally {
                        await refreshPairings();
                      }
                    })}>Confirm disconnect</button>
                </div>
              </div>}
            </div>
            );
          })}
        </div>}
      </section>}

      {(busy || status) && <p className="mt-3 text-ui-secondary" role="status">{busy || status}</p>}
      {pendingConflict && (
        <div role="alertdialog" aria-labelledby="online-panel-conflict-title" className="mt-3 space-y-2.5 rounded-md border border-ui-amber/40 bg-ui-elevated/90 p-3 text-[12px]">
          <div className="flex items-start gap-2">
            <AlertTriangle size={16} className="mt-0.5 shrink-0 text-ui-amber" aria-hidden="true" />
            <div className="min-w-0 flex-1 space-y-1">
              <p id="online-panel-conflict-title" className="font-semibold text-ui-amber">
                Remote update detected from another computer
              </p>
              <p className="text-ui-secondary">
                Changed by: <span className="font-mono font-medium break-all text-ui-ink">{pendingConflict.conflict.email}</span>
              </p>
              <p className="text-ui-secondary">
                Action: <span className="font-medium text-ui-ink">{pendingConflict.conflict.action}</span>
              </p>
              <p className="text-[11px] text-ui-muted">
                If you continue, your collections will automatically rewrite the updates made by {pendingConflict.conflict.email}.
              </p>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className={actionStyle} disabled={!!busy} onClick={() => setPendingConflict(null)}>
              Cancel
            </button>
            <button
              type="button"
              disabled={!!busy}
              className="cursor-pointer rounded bg-ui-amber px-3 py-1.5 font-semibold text-black hover:opacity-90 disabled:opacity-50"
              onClick={() => share(pendingConflict.recipientEmail, true, pendingConflict.folderIds)}
            >
              Continue & Overwrite
            </button>
          </div>
        </div>
      )}
      {error && <p className="mt-3 break-words text-ui-error-text" role="alert">{error}</p>}
    </dialog>
  );
}
