import { useEffect, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';

export function UpdateNotice() {
  const [update, setUpdate] = useState<Update>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    void check().then(result => {
      if (active && result) setUpdate(result);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  if (!update) return null;
  async function install() {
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
  }
  return <div role="status" className="fixed bottom-8 right-4 z-[100] w-80 rounded-lg border border-ui-border bg-ui-surface p-4 text-ui-ink shadow-xl">
    <p className="font-semibold">PostDove {update.version} is available</p>
    {status && <p className="mt-2 break-words text-xs text-ui-secondary">{status}</p>}
    <div className="mt-3 flex justify-end gap-2">
      <button type="button" disabled={busy} onClick={() => setUpdate(undefined)} className="rounded border border-ui-border px-3 py-1.5 text-xs">Later</button>
      <button type="button" disabled={busy} onClick={() => void install()} className="rounded bg-ui-accent px-3 py-1.5 text-xs font-semibold text-ui-on-accent">{busy ? 'Updating…' : 'Update and restart'}</button>
    </div>
  </div>;
}
