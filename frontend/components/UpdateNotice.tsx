import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { RefreshCw, Sparkles, X } from 'lucide-react';
import pkg from '../../package.json';
import {
  RELEASE_NOTES,
  mergeReleaseNotes,
  normalizeVersion,
  parseGitHubRelease,
  type GitHubReleasePayload,
  type ReleaseNoteEntry,
} from '../data/releaseNotes';

export interface AppUpdateState {
  supported: boolean;
  desktop: boolean;
  version: string;
  update?: Update;
  webLatest?: { version: string; body?: string; date?: string; url?: string };
  status: string;
  busy: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  whatsNewOpen: boolean;
  setWhatsNewOpen: (open: boolean) => void;
  checkUpdate: (showResult: boolean) => Promise<void>;
  install: () => Promise<void>;
}

async function fetchGitHubReleasesBrowser(): Promise<GitHubReleasePayload[]> {
  const resp = await fetch('https://api.github.com/repos/fiansyahm31125/postdove-releases/releases?per_page=8', {
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!resp.ok) return [];
  const data = (await resp.json()) as Array<{
    draft?: boolean;
    tag_name?: string;
    name?: string;
    body?: string;
    published_at?: string;
    html_url?: string;
  }>;
  return (Array.isArray(data) ? data : [])
    .filter((rel) => !rel.draft)
    .map((rel) => ({
      tag: rel.tag_name ?? '',
      name: rel.name ?? '',
      body: rel.body ?? '',
      publishedAt: rel.published_at ?? '',
      url: rel.html_url ?? '',
    }));
}

export function useAppUpdate(): AppUpdateState {
  const desktop = isTauri();
  const supported = true;
  const [version, setVersion] = useState(() => (desktop ? '' : pkg.version));
  const [update, setUpdate] = useState<Update>();
  const [webLatest, setWebLatest] = useState<AppUpdateState['webLatest']>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);

  const checkUpdate = useCallback(async (showResult: boolean) => {
    setBusy(true);
    setStatus('Checking for updates…');
    try {
      if (!desktop) {
        const list = await fetchGitHubReleasesBrowser().catch(() => []);
        const latest = list[0];
        const latestVer = normalizeVersion(latest?.tag ?? '');
        if (latestVer && latestVer.localeCompare(pkg.version, undefined, { numeric: true }) > 0) {
          setWebLatest({
            version: latestVer,
            body: latest?.body,
            date: latest?.publishedAt,
            url: latest?.url,
          });
          setStatus(`PostDove v${latestVer} is available on GitHub.`);
          setOpen(true);
        } else {
          setWebLatest(undefined);
          setStatus('PostDove is up to date.');
          if (showResult) setOpen(true);
        }
        return;
      }
      const result = await check();
      setUpdate(result ?? undefined);
      setStatus(result ? `PostDove ${result.version} is available.` : 'PostDove is up to date.');
      if (result || showResult) setOpen(true);
    } catch (error) {
      setStatus(`Could not check for updates: ${String(error)}`);
      if (showResult) setOpen(true);
    } finally {
      setBusy(false);
    }
  }, [desktop]);

  useEffect(() => {
    if (desktop) {
      void getVersion().then(setVersion).catch(() => setVersion(pkg.version));
    } else {
      setVersion(pkg.version);
    }
    void checkUpdate(false);
  }, [desktop, checkUpdate]);

  const install = useCallback(async () => {
    if (!update) return;
    setBusy(true);
    setStatus('Downloading update…');
    try {
      await update.downloadAndInstall();
      setStatus('Restarting PostDove…');
      await relaunch();
    } catch (error) {
      setStatus(`Update failed: ${String(error)}`);
      setBusy(false);
    }
  }, [update]);

  return {
    supported,
    desktop,
    version,
    update,
    webLatest,
    status,
    busy,
    open,
    setOpen,
    whatsNewOpen,
    setWhatsNewOpen,
    checkUpdate,
    install,
  };
}

export function UpdateStatusButton({
  updater,
  inline = false,
}: {
  updater: AppUpdateState;
  inline?: boolean;
}) {
  if (!updater.supported) return null;
  const label = updater.update
    ? `Update v${updater.update.version}`
    : `v${updater.version || '…'}`;
  return (
    <button
      type="button"
      onClick={() => {
        updater.setOpen(true);
        void updater.checkUpdate(true);
      }}
      title={
        updater.update
          ? `Update ${updater.update.version} available — click to install`
          : `PostDove v${updater.version || '…'} · Click to check updates & release notes`
      }
      aria-label="Check for updates and release notes"
      className={
        inline
          ? `inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 font-mono text-[10px] transition-colors cursor-pointer ${
              updater.update
                ? 'text-ui-accent hover:bg-ui-elevated'
                : 'text-ui-secondary hover:bg-ui-elevated hover:text-ui-ink'
            }`
          : 'fixed bottom-3 right-4 z-[60] h-[26px] whitespace-nowrap rounded border border-ui-border bg-ui-surface px-2.5 font-mono text-[10px] text-ui-secondary hover:bg-ui-elevated hover:text-ui-ink cursor-pointer'
      }
    >
      <span>{label}</span>
      {inline && (
        <span
          aria-hidden="true"
          className={`w-1.5 h-1.5 rounded-full ${
            updater.update ? 'bg-ui-accent animate-pulse' : 'bg-ui-green/80'
          }`}
        />
      )}
    </button>
  );
}

const CATEGORY_BADGE: Record<'new' | 'improved' | 'fixed', { label: string; className: string }> = {
  new: {
    label: 'New',
    className: 'border-ui-green/35 bg-ui-green/12 text-ui-green',
  },
  improved: {
    label: 'Improved',
    className: 'border-ui-sky/35 bg-ui-sky/12 text-ui-sky',
  },
  fixed: {
    label: 'Fixed',
    className: 'border-ui-amber/35 bg-ui-amber/12 text-ui-amber',
  },
};

function WhatsNewModal({
  updater,
  notes,
  loadingRemote,
  onRefreshNotes,
}: {
  updater: AppUpdateState;
  notes: ReleaseNoteEntry[];
  loadingRemote: boolean;
  onRefreshNotes: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const preferredVersion = normalizeVersion(
    updater.update?.version ?? updater.webLatest?.version ?? updater.version ?? notes[0]?.version ?? ''
  );
  const [selectedVersion, setSelectedVersion] = useState(preferredVersion);

  useEffect(() => {
    setSelectedVersion(preferredVersion);
  }, [preferredVersion]);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    closeBtn.current?.focus();

    let pressedOutside = false;
    const isOutside = (event: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      return (
        event.clientX < rect.left
        || event.clientX > rect.right
        || event.clientY < rect.top
        || event.clientY > rect.bottom
      );
    };
    const onPointerDown = (event: PointerEvent) => {
      pressedOutside = isOutside(event);
    };
    const onPointerUp = (event: PointerEvent) => {
      if (pressedOutside && isOutside(event)) {
        el.close();
      }
      pressedOutside = false;
    };

    if (!('closedBy' in HTMLDialogElement.prototype)) {
      el.addEventListener('pointerdown', onPointerDown);
      el.addEventListener('pointerup', onPointerUp);
    }
    return () => {
      el.removeEventListener('pointerdown', onPointerDown);
      el.removeEventListener('pointerup', onPointerUp);
      if (el.open) el.close();
    };
  }, []);

  const activeEntry =
    notes.find((entry) => entry.version === selectedVersion) ?? notes[0] ?? RELEASE_NOTES[0];

  return (
    <dialog
      ref={dialog}
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby="whats-new-title"
      onClose={() => updater.setWhatsNewOpen(false)}
      className="appearance-dialog m-auto max-h-[85dvh] w-[min(94vw,560px)] overflow-hidden rounded-xl border border-ui-border bg-ui-surface p-0 text-ui-ink shadow-2xl backdrop:bg-black/65"
    >
      <div className="flex max-h-[85dvh] flex-col">
        <header className="flex items-start justify-between gap-3 border-b border-ui-border px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Sparkles size={17} className="shrink-0 text-ui-accent" aria-hidden="true" />
              <h1 id="whats-new-title" className="text-[15px] font-semibold">
                What&apos;s New in PostDove
              </h1>
            </div>
            <p className="mt-1 text-[12px] text-ui-secondary">
              Installed: <span className="font-mono text-ui-ink">v{updater.version || '…'}</span>
              {(updater.update ?? updater.webLatest) ? (
                <span className="ml-2 font-mono text-ui-accent">
                  · Update v{(updater.update ?? updater.webLatest)!.version} ready
                </span>
              ) : (
                <span className="ml-2 text-ui-green">· Up to date</span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={loadingRemote}
              onClick={onRefreshNotes}
              title="Refresh release notes from GitHub"
              aria-label="Refresh release notes"
              className="cursor-pointer rounded p-1.5 text-ui-secondary hover:bg-ui-hover hover:text-ui-ink disabled:opacity-50"
            >
              <RefreshCw size={14} className={loadingRemote ? 'animate-spin' : ''} aria-hidden="true" />
            </button>
            <button
              ref={closeBtn}
              type="button"
              aria-label="Close What's New"
              onClick={() => updater.setWhatsNewOpen(false)}
              className="cursor-pointer rounded p-1.5 text-ui-secondary hover:bg-ui-hover hover:text-ui-ink"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </header>

        <nav
          aria-label="Release versions"
          className="flex items-center gap-1.5 overflow-x-auto border-b border-ui-border bg-ui-canvas/60 px-5 py-2.5"
        >
          {notes.map((entry) => {
            const isSelected = entry.version === activeEntry.version;
            const isCurrent = entry.version === normalizeVersion(updater.version || '');
            const isAvailable =
              Boolean(updater.update ?? updater.webLatest)
              && entry.version === normalizeVersion((updater.update ?? updater.webLatest)?.version ?? '');
            return (
              <button
                key={entry.version}
                type="button"
                aria-pressed={isSelected}
                onClick={() => setSelectedVersion(entry.version)}
                className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] transition-colors ${
                  isSelected
                    ? 'border-ui-accent bg-ui-accent/15 font-semibold text-ui-ink'
                    : 'border-ui-border bg-ui-surface text-ui-secondary hover:bg-ui-hover hover:text-ui-ink'
                }`}
              >
                <span>v{entry.version}</span>
                {isAvailable && (
                  <span className="rounded bg-ui-accent px-1 py-0.2 font-sans text-[9px] font-semibold text-ui-on-accent">
                    New
                  </span>
                )}
                {!isAvailable && isCurrent && (
                  <span className="rounded bg-ui-green/20 px-1 py-0.2 font-sans text-[9px] font-medium text-ui-green">
                    Current
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {activeEntry && (
            <>
              <div className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-[14px] font-semibold text-ui-strong">
                    v{activeEntry.version} — {activeEntry.title}
                  </h2>
                  {activeEntry.date && (
                    <span className="font-mono text-[11px] text-ui-muted">
                      {activeEntry.date}
                    </span>
                  )}
                </div>
                <p className="text-[12.5px] text-ui-secondary">{activeEntry.summary}</p>
              </div>

              <ul className="space-y-2.5">
                {activeEntry.items.map((item, idx) => {
                  const badge = CATEGORY_BADGE[item.category];
                  return (
                    <li
                      key={`${activeEntry.version}-${idx}`}
                      className="flex items-start gap-2.5 rounded-md border border-ui-border/80 bg-ui-elevated/45 px-3 py-2.5 text-[12.5px]"
                    >
                      <span
                        className={`mt-0.5 shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                      <span className="min-w-0 leading-relaxed text-ui-ink">{item.text}</span>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>

        <footer className="flex items-center justify-between gap-2 border-t border-ui-border bg-ui-canvas/50 px-5 py-3">
          <span className="text-[11px] text-ui-muted">
            {updater.status || `PostDove v${updater.version || '…'}`}
          </span>
          <div className="flex items-center gap-2">
            {updater.update && (
              <button
                type="button"
                disabled={updater.busy}
                onClick={() => {
                  updater.setWhatsNewOpen(false);
                  void updater.install();
                }}
                className="cursor-pointer rounded bg-ui-accent px-3 py-1.5 text-[12px] font-semibold text-ui-on-accent hover:bg-ui-accent-hover disabled:opacity-50"
              >
                {updater.busy ? 'Updating…' : `Update to v${updater.update.version}`}
              </button>
            )}
            <button
              type="button"
              onClick={() => updater.setWhatsNewOpen(false)}
              className="cursor-pointer rounded border border-ui-border bg-ui-surface px-3 py-1.5 text-[12px] font-medium text-ui-ink hover:bg-ui-hover"
            >
              Close
            </button>
          </div>
        </footer>
      </div>
    </dialog>
  );
}

export function UpdateDialog({ updater }: { updater: AppUpdateState }) {
  const [remoteReleases, setRemoteReleases] = useState<GitHubReleasePayload[]>([]);
  const [loadingNotes, setLoadingNotes] = useState(false);

  const loadRemoteNotes = useCallback(() => {
    setLoadingNotes(true);
    const fetcher = updater.desktop
      ? invoke<GitHubReleasePayload[]>('fetch_release_notes')
      : fetchGitHubReleasesBrowser();
    void fetcher
      .then((list) => {
        if (Array.isArray(list)) setRemoteReleases(list);
      })
      .catch(() => {})
      .finally(() => setLoadingNotes(false));
  }, [updater.desktop]);

  useEffect(() => {
    if (updater.open || updater.whatsNewOpen) {
      loadRemoteNotes();
    }
  }, [updater.open, updater.whatsNewOpen, loadRemoteNotes]);

  const notes = useMemo(() => {
    const mergedRemote = [...remoteReleases];
    const avail = updater.update ?? updater.webLatest;
    if (avail) {
      const updateTag = `v${normalizeVersion(avail.version)}`;
      if (!mergedRemote.some((item) => normalizeVersion(item.tag ?? '') === normalizeVersion(updateTag))) {
        mergedRemote.unshift({
          tag: updateTag,
          name: `Postdove ${updateTag}`,
          body: avail.body ?? '',
          publishedAt: avail.date,
        });
      }
    }
    return mergeReleaseNotes(mergedRemote, updater.version);
  }, [remoteReleases, updater.update, updater.webLatest, updater.version]);

  const highlightEntry = useMemo(() => {
    const target = normalizeVersion(updater.update?.version ?? updater.webLatest?.version ?? updater.version ?? '');
    return notes.find((entry) => entry.version === target) ?? notes[0];
  }, [notes, updater.update, updater.webLatest, updater.version]);

  const hasAvailUpdate = Boolean(updater.update ?? updater.webLatest);
  const availVersion = (updater.update ?? updater.webLatest)?.version;

  return (
    <>
      {updater.open && (
        <div
          role="status"
          className="fixed bottom-8 right-4 z-[100] w-80 rounded-lg border border-ui-border bg-ui-surface p-4 text-ui-ink shadow-xl"
        >
          <div className="flex items-center justify-between gap-2">
            <p className="font-semibold">PostDove v{updater.version || '…'}</p>
            <span
              className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
                hasAvailUpdate
                  ? 'bg-ui-accent/15 text-ui-accent'
                  : 'bg-ui-green/15 text-ui-green'
              }`}
            >
              {hasAvailUpdate ? `v${availVersion} available` : 'Up to date'}
            </span>
          </div>

          <p className="mt-1.5 break-words text-xs text-ui-secondary">{updater.status}</p>

          {highlightEntry && (
            <div className="mt-2.5 rounded-md border border-ui-border/80 bg-ui-canvas/60 px-2.5 py-2 text-[11.5px]">
              <p className="font-medium text-ui-ink">
                v{highlightEntry.version} · {highlightEntry.title}
              </p>
              <p className="mt-0.5 line-clamp-2 text-[11px] text-ui-secondary">
                {highlightEntry.summary}
              </p>
            </div>
          )}

          <div className="mt-3 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => {
                updater.setOpen(false);
                updater.setWhatsNewOpen(true);
              }}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-ui-accent/35 bg-ui-accent/10 px-2.5 py-1.5 text-xs font-medium text-ui-accent hover:bg-ui-accent/20"
            >
              <Sparkles size={12} aria-hidden="true" />
              <span>What&apos;s new?</span>
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => updater.setOpen(false)}
                className="rounded border border-ui-border px-3 py-1.5 text-xs hover:bg-ui-hover cursor-pointer"
              >
                Close
              </button>
              {updater.update && (
                <button
                  type="button"
                  disabled={updater.busy}
                  onClick={() => void updater.install()}
                  className="rounded bg-ui-accent px-3 py-1.5 text-xs font-semibold text-ui-on-accent hover:bg-ui-accent-hover cursor-pointer"
                >
                  {updater.busy ? 'Updating…' : 'Update and restart'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {updater.whatsNewOpen && (
        <WhatsNewModal
          updater={updater}
          notes={notes}
          loadingRemote={loadingNotes}
          onRefreshNotes={loadRemoteNotes}
        />
      )}
    </>
  );
}

export function UpdateNotice() {
  const updater = useAppUpdate();
  if (!updater.supported) return null;
  return (
    <>
      <UpdateStatusButton updater={updater} />
      <UpdateDialog updater={updater} />
    </>
  );
}
