import { createRoot } from 'react-dom/client';
import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import App from './App';
import { UpdateDialog, UpdateStatusButton, useAppUpdate } from './components/UpdateNotice';
import { WindowTitleControls } from './components/WindowTitleControls';
import { loadDesktopWorkspace, loadWebWorkspace, type StudioWorkspace } from './main';
import { disconnectWebWorkspace, prepareWebSignIn, webSignInConfigured } from './webDrive';
import { fetchWebMirrorWorkspace, probeWebMirror, subscribeWebMirrorEvents } from './utils/webMirror';
import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource/inter/latin-700.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '@fontsource/jetbrains-mono/latin-500.css';
import '@fontsource/jetbrains-mono/latin-600.css';
import '@fontsource/jetbrains-mono/latin-700.css';
import './index.css';

function Desktop() {
  const updater = useAppUpdate();
  const [initial, setInitial] = useState<StudioWorkspace>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [signedIn, setSignedIn] = useState(false);
  const desktop = isTauri();
  const [restoring, setRestoring] = useState(desktop);
  const [oauthReady, setOAuthReady] = useState(desktop);
  const [mirrorMode, setMirrorMode] = useState<'checking' | 'active' | 'off'>(desktop ? 'off' : 'checking');
  const [logoutCountdown, setLogoutCountdown] = useState<number | null>(null);

  async function signOutFromGate() {
    setLogoutCountdown(null);
    setError('');
    setSignedIn(false);
    setInitial(undefined);
    if (desktop) {
      await invoke('google_logout').catch(() => {});
    } else {
      disconnectWebWorkspace();
    }
  }

  useEffect(() => {
    if (!desktop || !signedIn || !error || restoring || busy) {
      setLogoutCountdown(null);
      return;
    }
    setLogoutCountdown(20);
    const interval = window.setInterval(() => {
      setLogoutCountdown((prev) => {
        if (prev === null) return null;
        if (prev <= 1) {
          window.clearInterval(interval);
          void signOutFromGate();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [desktop, signedIn, error, restoring, busy]);

  useEffect(() => {
    if (!desktop) return;
    let cancelled = false;
    void invoke<{ email: string } | null>('google_restore_session')
      .then(async (profile) => {
        if (cancelled) return;
        if (!profile) {
          setRestoring(false);
          return;
        }
        setSignedIn(true);
        const ws = await loadDesktopWorkspace();
        if (!cancelled) setInitial(ws);
      })
      .catch((err) => {
        if (!cancelled) setError(String(err));
      })
      .finally(() => {
        if (!cancelled) setRestoring(false);
      });
    return () => { cancelled = true; };
  }, [desktop]);

  useEffect(() => {
    if (desktop) return;
    let cancelled = false;
    let unsubscribe = () => {};

    async function loadMirroredWorkspace() {
      try {
        const res = await fetchWebMirrorWorkspace();
        if (cancelled) return;
        if (res.ready && res.workspace) {
          setInitial(res.workspace);
          setError('');
        }
      } catch (err) {
        if (!cancelled) setError(String(err));
      }
    }

    void probeWebMirror().then((status) => {
      if (cancelled) return;
      if (status.active) {
        setMirrorMode('active');
        if (status.ready) {
          void loadMirroredWorkspace();
        }
        unsubscribe = subscribeWebMirrorEvents((evt) => {
          if (evt.ready) {
            void loadMirroredWorkspace();
          }
        });
        return;
      }
      setMirrorMode('off');
      if (webSignInConfigured) {
        void prepareWebSignIn().then(() => {
          if (!cancelled) setOAuthReady(true);
        }, (err) => {
          if (!cancelled) setError(String(err));
        });
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [desktop]);

  async function signIn() {
    setBusy(true);
    setError('');
    try {
      if (!desktop) {
        setInitial(await loadWebWorkspace());
        return;
      }
      if (!signedIn) {
        await invoke('google_login', { drive: true });
        setSignedIn(true);
      }
      try {
        setInitial(await loadDesktopWorkspace());
      } catch (loadError) {
        // Restored account, but Google Drive access expired or was revoked:
        // reconnect Drive instead of retrying a load that cannot succeed.
        if (!String(loadError).includes('Connect your Google Drive account')) throw loadError;
        await invoke('google_login', { drive: true });
        setInitial(await loadDesktopWorkspace());
      }
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy(false);
    }
  }

  if (initial) {
    return (
      <>
        <App
          initial={initial}
          webMirror={mirrorMode === 'active'}
          updateControl={<UpdateStatusButton updater={updater} inline />}
          onLogout={() => {
            if (!desktop && mirrorMode !== 'active') disconnectWebWorkspace();
            setInitial(undefined);
            setSignedIn(false);
            document.documentElement.dataset.mode = 'dark';
            document.documentElement.dataset.style = 'minimalism';
          }}
        />
        <UpdateDialog updater={updater} />
      </>
    );
  }

  if (!desktop && mirrorMode !== 'off') {
    return (
      <div className="h-screen w-screen flex flex-col overflow-hidden bg-ui-canvas text-ui-ink">
        <main className="flex-1 min-h-0 grid place-items-center bg-ui-canvas p-5 text-ui-ink">
          <section className="w-full max-w-md rounded-lg border border-ui-border bg-ui-surface p-6" aria-labelledby="mirror-wait-title">
            <h1 id="mirror-wait-title" className="text-xl font-semibold">
              {mirrorMode === 'checking' ? 'Connecting to PostDove…' : 'PostDove Web Mode Mirror'}
            </h1>
            <p className="mt-2 text-ui-secondary">
              {mirrorMode === 'checking'
                ? 'Memeriksa koneksi Web Mode lokal dari PostDove Desktop…'
                : 'Web Mode aktif di localhost. Silakan login di aplikasi PostDove Desktop — workspace akan otomatis muncul di sini tanpa perlu login ulang.'}
            </p>
            {error && <p className="mt-3 break-words text-ui-error-text" role="alert">{error}</p>}
          </section>
        </main>
      </div>
    );
  }

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-ui-canvas text-ui-ink">
      {desktop && (
        <div
          data-tauri-drag-region
          className="h-[38px] pl-3 pr-0 bg-ui-surface border-b border-ui-border flex items-center justify-between shrink-0 select-none"
        >
          <span data-tauri-drag-region aria-label="PostDove" role="img" className="inline-flex items-center text-[14px] font-semibold tracking-[-0.02em] text-ui-ink whitespace-nowrap">
            <span aria-hidden="true">PostDo</span>
            <svg viewBox="0 0 24 24" className="h-[16px] w-[16px] shrink-0 text-ui-accent" fill="currentColor" aria-hidden="true">
              <path d="M1.5 3.5c3.8 1.3 7.1 4 10.5 8.4l2.1-3.2c.8-1.2 1.9-1.5 3-1l2-1-.8 2.1c3-3.2 4.2-4.1 4.2-4.1-.9 4.4-3 7.9-7.3 10.2L12 21l-3.2-5.6C4.7 13.6 2.8 9.8 1.5 3.5Z" />
            </svg>
            <span aria-hidden="true">e</span>
          </span>
          <div data-tauri-drag-region className="flex-1 self-stretch" />
          <WindowTitleControls heightClass="h-[38px]" />
        </div>
      )}
      <main className="flex-1 min-h-0 grid place-items-center bg-ui-canvas p-5 text-ui-ink">
        <section className="w-full max-w-sm rounded-lg border border-ui-border bg-ui-surface p-6" aria-labelledby="sign-in-title">
          <h1 id="sign-in-title" className="text-xl font-semibold">{desktop ? 'Sign in to PostDove' : 'PostDove Web'}</h1>
          <p className="mt-2 text-ui-secondary">Sign in and connect Google Drive to open your private workspace.</p>
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <button type="button" disabled={busy || restoring || !oauthReady} onClick={() => void signIn()}
              className="cursor-pointer rounded border border-ui-border bg-ui-elevated px-4 py-2 hover:bg-ui-hover disabled:opacity-50">
              {restoring ? 'Restoring session…' : signedIn ? 'Retry opening workspace' : 'Sign in with Google'}
            </button>
            {signedIn && !restoring && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void signOutFromGate()}
                className="cursor-pointer rounded border border-ui-border px-3 py-2 text-ui-secondary hover:bg-ui-hover hover:text-ui-ink disabled:opacity-50"
              >
                Logout
              </button>
            )}
          </div>
          {(busy || restoring) && (
            <p className="mt-3 text-ui-secondary" role="status">
              {restoring ? 'Checking saved Google session…' : 'Continue in your browser…'}
            </p>
          )}
          {!desktop && !webSignInConfigured && <p className="mt-3 text-ui-secondary" role="status">Google Web OAuth has not been configured for this deployment.</p>}
          {error && <p className="mt-3 break-words text-ui-error-text" role="alert">{error}</p>}
          {logoutCountdown !== null && (
            <p className="mt-2 text-[12px] text-ui-secondary" role="status">
              Logging out automatically in {logoutCountdown}s…
            </p>
          )}
        </section>
      </main>
      <UpdateStatusButton updater={updater} />
      <UpdateDialog updater={updater} />
    </div>
  );
}

/**
 * Last line of defence: an unexpected render error shows a recoverable screen
 * instead of a blank window. Saved work is untouched (it lives in the workspace).
 */
class AppErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('PostDove crashed while rendering', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <main className="h-screen w-screen grid place-items-center bg-ui-canvas text-ui-ink p-6">
        <section role="alert" className="w-full max-w-[460px] rounded-2xl border border-ui-border bg-ui-surface p-6 ide-shadow">
          <h1 className="text-[16px] font-semibold">Something went wrong</h1>
          <p className="mt-2 text-[13px] text-ui-secondary">
            PostDove hit an unexpected error. Your saved collections are safe — reload to continue.
          </p>
          <pre className="mt-3 max-h-[140px] overflow-auto rounded-lg border border-ui-border bg-ui-canvas p-2.5 font-mono text-[11px] text-ui-danger whitespace-pre-wrap">
            {error.message || String(error)}
          </pre>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="h-[32px] px-3 rounded-lg border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[12px] font-medium cursor-pointer"
            >
              Try again
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="ide-cta h-[32px] px-3 rounded-lg bg-ui-accent hover:bg-ui-accent-hover text-white text-[12px] font-semibold cursor-pointer"
            >
              Reload PostDove
            </button>
          </div>
        </section>
      </main>
    );
  }
}

createRoot(document.getElementById('root')!).render(
  <AppErrorBoundary>
    <Desktop />
  </AppErrorBoundary>,
);
