import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import App from './App';
import { UpdateDialog, UpdateStatusButton, useAppUpdate } from './components/UpdateNotice';
import { loadDesktopWorkspace, loadWebWorkspace, type StudioWorkspace } from './main';
import { disconnectWebWorkspace, prepareWebSignIn, webSignInConfigured } from './webDrive';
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
  const [oauthReady, setOAuthReady] = useState(desktop);

  useEffect(() => {
    if (desktop || !webSignInConfigured) return;
    void prepareWebSignIn().then(() => setOAuthReady(true), error => setError(String(error)));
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
      setInitial(await loadDesktopWorkspace());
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
          updateControl={<UpdateStatusButton updater={updater} inline />}
          onLogout={() => {
            if (!desktop) disconnectWebWorkspace();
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

  return (
    <>
      <main className="grid h-full place-items-center bg-ui-canvas p-5 text-ui-ink">
        <section className="w-full max-w-sm rounded-lg border border-ui-border bg-ui-surface p-6" aria-labelledby="sign-in-title">
          <h1 id="sign-in-title" className="text-xl font-semibold">{desktop ? 'Sign in to PostDove' : 'PostDove Web'}</h1>
          <p className="mt-2 text-ui-secondary">Sign in and connect Google Drive to open your private workspace.</p>
          <button type="button" disabled={busy || !oauthReady} onClick={() => void signIn()}
            className="mt-5 cursor-pointer rounded border border-ui-border bg-ui-elevated px-4 py-2 hover:bg-ui-hover disabled:opacity-50">
            {signedIn ? 'Retry opening workspace' : 'Sign in with Google'}
          </button>
          {busy && <p className="mt-3 text-ui-secondary" role="status">Continue in your browser…</p>}
          {!desktop && !webSignInConfigured && <p className="mt-3 text-ui-secondary" role="status">Google Web OAuth has not been configured for this deployment.</p>}
          {error && <p className="mt-3 break-words text-ui-error-text" role="alert">{error}</p>}
        </section>
      </main>
      <UpdateStatusButton updater={updater} />
      <UpdateDialog updater={updater} />
    </>
  );
}

createRoot(document.getElementById('root')!).render(<Desktop />);
