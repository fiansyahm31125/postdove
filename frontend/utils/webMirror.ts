import { isTauri } from '@tauri-apps/api/core';
import type { StudioWorkspace } from '../main';

export interface WebMirrorStatus {
  active: boolean;
  ready: boolean;
  version: number;
  port?: number;
}

export interface WebMirrorWorkspacePayload {
  ready: boolean;
  version: number;
  workspace: StudioWorkspace | null;
}

export interface WebMirrorEvent {
  version: number;
  ready: boolean;
}

let mirrorActive = false;
let lastPushedVersion = 0;

// Desktop opens this page as http://localhost:PORT/#t=<token>. The fragment is never
// sent to a server; we keep the token for this tab only and remove it from the address bar.
const TOKEN_KEY = 'postdove.webMirrorToken';
let mirrorToken: string | null = null;

function readMirrorToken(): string | null {
  if (mirrorToken) return mirrorToken;
  if (typeof window === 'undefined') return null;
  const match = /[#&]t=([A-Za-z0-9_-]+)/.exec(window.location.hash);
  if (match) {
    mirrorToken = match[1];
    try {
      window.sessionStorage.setItem(TOKEN_KEY, mirrorToken);
    } catch {
      // Private mode: the in-memory copy still works for this page load.
    }
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    return mirrorToken;
  }
  try {
    mirrorToken = window.sessionStorage.getItem(TOKEN_KEY);
  } catch {
    mirrorToken = null;
  }
  return mirrorToken;
}

function mirrorHeaders(extra?: Record<string, string>): Record<string, string> {
  const token = readMirrorToken();
  return { ...(extra ?? {}), ...(token ? { 'X-PostDove-Token': token } : {}) };
}

/** True when this page is a Desktop mirror that we cannot talk to without opening it from Desktop. */
export function mirrorNeedsToken(): boolean {
  return mirrorActive && !readMirrorToken();
}

export function isWebMirrorActive(): boolean {
  return mirrorActive;
}

export function getLastPushedMirrorVersion(): number {
  return lastPushedVersion;
}

function isLoopbackLocation(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

export async function probeWebMirror(): Promise<WebMirrorStatus> {
  if (isTauri() || !isLoopbackLocation()) {
    mirrorActive = false;
    return { active: false, ready: false, version: 0 };
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 1500);
  try {
    const resp = await fetch('/api/web-mode/status', {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!resp.ok) {
      mirrorActive = false;
      return { active: false, ready: false, version: 0 };
    }
    const data = (await resp.json()) as { mirror?: boolean; ready?: boolean; version?: number; port?: number };
    if (data?.mirror === true) {
      mirrorActive = true;
      // Without the token every data route answers 401: behave as not mirrored
      // (plain web app) instead of failing on each call.
      if (!readMirrorToken()) {
        mirrorActive = false;
        return { active: false, ready: false, version: 0 };
      }
      return {
        active: true,
        ready: Boolean(data.ready),
        version: typeof data.version === 'number' ? data.version : 0,
        port: typeof data.port === 'number' ? data.port : undefined,
      };
    }
  } catch {
    // Not served by PostDove Desktop Web Mode.
  } finally {
    window.clearTimeout(timer);
  }
  mirrorActive = false;
  return { active: false, ready: false, version: 0 };
}

export async function fetchWebMirrorWorkspace(): Promise<WebMirrorWorkspacePayload> {
  const resp = await fetch('/api/web-mode/workspace', { cache: 'no-store', headers: mirrorHeaders() });
  if (!resp.ok) {
    throw new Error(`Could not fetch mirrored workspace (HTTP ${resp.status}).`);
  }
  const data = (await resp.json()) as WebMirrorWorkspacePayload;
  return {
    ready: Boolean(data.ready),
    version: typeof data.version === 'number' ? data.version : 0,
    workspace: data.workspace ?? null,
  };
}

export async function pushWebMirrorWorkspace(workspace: StudioWorkspace): Promise<number> {
  const { driveSession: _ignored, ...clean } = workspace;
  const resp = await fetch('/api/web-mode/workspace', {
    method: 'POST',
    headers: mirrorHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ workspace: clean }),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(text || `Could not sync workspace to PostDove Desktop (HTTP ${resp.status}).`);
  }
  const data = (await resp.json()) as { version?: number };
  if (typeof data.version === 'number') {
    lastPushedVersion = data.version;
    return data.version;
  }
  return lastPushedVersion;
}

export async function executeViaWebMirror<T>(
  request: {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: string;
    multipart?: Array<{ key: string; fieldType: 'text' | 'file'; value: string; contentType: string }>;
    binaryFile?: string;
  },
  signal?: AbortSignal,
): Promise<T> {
  const resp = await fetch('/api/web-mode/execute', {
    method: 'POST',
    headers: mirrorHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(request),
    signal,
  });
  const payload = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(
      typeof (payload as { error?: unknown }).error === 'string'
        ? (payload as { error: string }).error
        : `PostDove Desktop execute failed (HTTP ${resp.status}).`,
    );
  }
  return payload as T;
}

export function subscribeWebMirrorEvents(onEvent: (event: WebMirrorEvent) => void): () => void {
  if (typeof EventSource === 'undefined') return () => {};
  const token = readMirrorToken();
  if (!token) return () => {};
  // EventSource cannot send headers, so the token rides in the query string.
  const es = new EventSource(`/api/web-mode/events?token=${encodeURIComponent(token)}`);
  const handle = (ev: MessageEvent) => {
    try {
      const parsed = JSON.parse(String(ev.data)) as Partial<WebMirrorEvent>;
      onEvent({
        version: typeof parsed.version === 'number' ? parsed.version : 0,
        ready: Boolean(parsed.ready),
      });
    } catch {
      // Ignore malformed SSE payloads.
    }
  };
  es.addEventListener('ready', handle as EventListener);
  es.addEventListener('workspace', handle as EventListener);
  return () => {
    es.removeEventListener('ready', handle as EventListener);
    es.removeEventListener('workspace', handle as EventListener);
    es.close();
  };
}
