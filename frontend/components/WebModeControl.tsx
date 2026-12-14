import { useCallback, useEffect, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { ExternalLink, Globe, X } from 'lucide-react';

interface WebModeStatus {
  enabled: boolean;
  port: number | null;
  url: string | null;
  bindAddress: string;
}

const INACTIVE: WebModeStatus = {
  enabled: false,
  port: null,
  url: null,
  bindAddress: '127.0.0.1',
};

export function WebModeControl() {
  const showWebMode = isTauri();
  const [status, setStatus] = useState<WebModeStatus>(INACTIVE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!showWebMode) return;
    let cancelled = false;
    invoke<WebModeStatus>('get_web_mode_status')
      .then((next) => {
        if (!cancelled && next) setStatus(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showWebMode]);

  const toggle = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await invoke<WebModeStatus>('set_web_mode', { enabled: !status.enabled });
      setStatus(next || INACTIVE);
    } catch (failure) {
      setError(String(failure instanceof Error ? failure.message : failure || 'Gagal mengubah status Web Mode.'));
    } finally {
      setBusy(false);
    }
  }, [busy, status.enabled]);

  const openInBrowser = useCallback(async () => {
    if (!status.enabled || !status.port) return;
    setError('');
    try {
      await invoke('open_web_mode_url');
    } catch (failure) {
      setError(String(failure instanceof Error ? failure.message : failure || 'Gagal membuka browser lokal.'));
    }
  }, [status.enabled, status.port]);

  if (!showWebMode) return null;

  return (
    <div className="inline-flex items-center gap-1 shrink-0">
      <button
        type="button"
        aria-pressed={status.enabled}
        disabled={busy}
        onClick={() => void toggle()}
        title={
          status.enabled && status.port
            ? `Nonaktifkan Web Mode (mirror aktif di 127.0.0.1:${status.port}, khusus lokal)`
            : 'Aktifkan Web Mode agar PostDove bisa di-mirror dan diakses lewat browser lokal (127.0.0.1)'
        }
        className={`inline-flex items-center gap-1.5 h-[20px] px-2 rounded-[4px] border text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 ${
          status.enabled
            ? 'border-ui-green/40 bg-ui-green/12 text-ui-green hover:bg-ui-green/18'
            : 'border-transparent text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated'
        }`}
      >
        <Globe className="w-3 h-3 shrink-0" aria-hidden="true" />
        <span>Web Mode</span>
        <span
          className={`w-1.5 h-1.5 rounded-full ${status.enabled ? 'bg-ui-green' : 'bg-ui-muted'}`}
          aria-hidden="true"
        />
      </button>

      {status.enabled && status.port && (
        <button
          type="button"
          onClick={() => void openInBrowser()}
          title={`Buka mirror web di http://localhost:${status.port} (hanya akses lokal 127.0.0.1)`}
          aria-label={`Buka Web Mode di http://localhost:${status.port}`}
          className="inline-flex items-center gap-1 h-[20px] px-1.5 rounded-[4px] border border-ui-border bg-ui-canvas hover:bg-ui-elevated text-[10.5px] font-mono text-ui-ink transition-colors cursor-pointer whitespace-nowrap"
        >
          <span className="text-ui-secondary">localhost:</span>
          <strong className="font-semibold text-ui-ink">{status.port}</strong>
          <ExternalLink className="w-2.5 h-2.5 text-ui-secondary" aria-hidden="true" />
        </button>
      )}

      {error && (
        <div
          role="alert"
          className="fixed bottom-9 left-3 z-50 flex items-center gap-2 max-w-[340px] rounded-[6px] border border-ui-danger/45 bg-ui-surface px-2.5 py-1.5 text-[11.5px] text-ui-error-text shadow-xl"
        >
          <span className="min-w-0 break-words">{error}</span>
          <button
            type="button"
            aria-label="Tutup pesan error Web Mode"
            onClick={() => setError('')}
            className="shrink-0 rounded p-0.5 text-ui-secondary hover:text-ui-ink hover:bg-ui-hover cursor-pointer"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
