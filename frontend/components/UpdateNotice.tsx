import { useCallback, useEffect, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';

export interface AppUpdateState {
  supported: boolean;
  version: string;
  update?: Update;
  status: string;
  busy: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  checkUpdate: (showResult: boolean) => Promise<void>;
  install: () => Promise<void>;
}

export function useAppUpdate(): AppUpdateState {
  const supported = isTauri();
  const [version, setVersion] = useState('');
  const [update, setUpdate] = useState<Update>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);

  const checkUpdate = useCallback(async (showResult: boolean) => {
    setBusy(true);
    setStatus('Checking for updates…');
    try {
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
  }, []);

  useEffect(() => {
    if (!supported) return;
    void getVersion().then(setVersion).catch(() => setVersion('unknown'));
    void checkUpdate(false);
  }, [supported, checkUpdate]);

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

  return { supported, version, update, status, busy, open, setOpen, checkUpdate, install };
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
      title={updater.update ? `Update ${updater.update.version} available — click to install` : `PostDove v${updater.version || '…'} · Click to check updates`}
      aria-label="Check for updates"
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

export function UpdateDialog({ updater }: { updater: AppUpdateState }) {
  if (!updater.supported || !updater.open) return null;
  return (
    <div
      role="status"
      className="fixed bottom-8 right-4 z-[100] w-80 rounded-lg border border-ui-border bg-ui-surface p-4 text-ui-ink shadow-xl"
    >
      <p className="font-semibold">PostDove v{updater.version || '…'}</p>
      <p className="mt-2 break-words text-xs text-ui-secondary">{updater.status}</p>
      <div className="mt-3 flex justify-end gap-2">
        <button
          type="button"
          onClick={() => updater.setOpen(false)}
          className="rounded border border-ui-border px-3 py-1.5 text-xs cursor-pointer"
        >
          Close
        </button>
        {updater.update && (
          <button
            type="button"
            disabled={updater.busy}
            onClick={() => void updater.install()}
            className="rounded bg-ui-accent px-3 py-1.5 text-xs font-semibold text-ui-on-accent cursor-pointer"
          >
            {updater.busy ? 'Updating…' : 'Update and restart'}
          </button>
        )}
      </div>
    </div>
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
