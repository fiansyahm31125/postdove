import type { StoredCookie } from '../types/api';
import { uid } from './httpUtils';

export function normalizeDomain(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/^\.+/, '');
  if (!trimmed) return '';
  if (trimmed.includes('://')) {
    try {
      return new URL(trimmed).hostname.toLowerCase();
    } catch {
      return trimmed;
    }
  }
  const withoutSlash = trimmed.split('/')[0];
  return withoutSlash.replace(/:\d+$/, '');
}

export function extractHostAndPath(targetUrl: string): { host: string; path: string; isHttps: boolean } | null {
  const trimmed = targetUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/')) {
    return {
      host: 'sandbox.local',
      path: trimmed.split('?')[0] || '/',
      isHttps: false,
    };
  }
  try {
    const u = new URL(trimmed);
    return {
      host: u.hostname.toLowerCase(),
      path: u.pathname || '/',
      isHttps: u.protocol === 'https:',
    };
  } catch {
    return null;
  }
}

export function parseRawSetCookie(
  raw: string,
  fallbackDomain = ''
): { cookie: Omit<StoredCookie, 'id' | 'updatedAt'>; deleted: boolean } | null {
  const trimmed = raw.trim().replace(/^set-cookie:\s*/i, '');
  if (!trimmed) return null;
  const parts = trimmed.split(';').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;

  const [nameVal, ...attrs] = parts;
  const eq = nameVal.indexOf('=');
  if (eq <= 0) return null;

  const key = nameVal.slice(0, eq).trim();
  const value = nameVal.slice(eq + 1).trim();
  if (!key) return null;

  let domain = normalizeDomain(fallbackDomain);
  let path = '/';
  let expires = '';
  let secure = false;
  let httpOnly = false;
  let deleted = false;

  for (const attr of attrs) {
    const lower = attr.toLowerCase();
    if (lower === 'secure') {
      secure = true;
    } else if (lower === 'httponly') {
      httpOnly = true;
    } else if (lower.startsWith('domain=')) {
      domain = normalizeDomain(attr.slice(7));
    } else if (lower.startsWith('path=')) {
      path = attr.slice(5).trim() || '/';
    } else if (lower.startsWith('max-age=')) {
      const secs = Number.parseInt(attr.slice(8).trim(), 10);
      if (Number.isFinite(secs)) {
        if (secs <= 0) deleted = true;
        else expires = new Date(Date.now() + secs * 1000).toISOString();
      }
    } else if (lower.startsWith('expires=') && !expires) {
      const rawExp = attr.slice(8).trim();
      const ts = Date.parse(rawExp);
      if (!Number.isNaN(ts)) {
        if (ts <= Date.now()) deleted = true;
        expires = new Date(ts).toISOString();
      } else {
        expires = rawExp;
      }
    }
  }

  return {
    cookie: { domain, path, key, value, expires, secure, httpOnly },
    deleted,
  };
}

export function formatRawSetCookie(cookie: Partial<StoredCookie>): string {
  const key = (cookie.key ?? '').trim();
  const value = cookie.value ?? '';
  const segments = [`${key}=${value}`];
  if (cookie.domain?.trim()) segments.push(`Domain=${normalizeDomain(cookie.domain)}`);
  if (cookie.path?.trim()) segments.push(`Path=${cookie.path.trim()}`);
  if (cookie.expires?.trim()) {
    const ts = Date.parse(cookie.expires);
    segments.push(`Expires=${Number.isNaN(ts) ? cookie.expires.trim() : new Date(ts).toUTCString()}`);
  }
  if (cookie.secure) segments.push('Secure');
  if (cookie.httpOnly) segments.push('HttpOnly');
  return segments.join('; ');
}

export function isCookieExpired(cookie: StoredCookie, nowMs = Date.now()): boolean {
  if (!cookie.expires?.trim()) return false;
  const ts = Date.parse(cookie.expires);
  return !Number.isNaN(ts) && ts <= nowMs;
}

export function matchCookiesForUrl(cookies: StoredCookie[], targetUrl: string): StoredCookie[] {
  const parsed = extractHostAndPath(targetUrl);
  if (!parsed || !cookies.length) return [];
  const now = Date.now();
  return cookies.filter((cookie) => {
    const domain = normalizeDomain(cookie.domain);
    if (!domain) return false;
    const hostMatch = parsed.host === domain || parsed.host.endsWith(`.${domain}`);
    if (!hostMatch) return false;
    const cookiePath = cookie.path?.trim() || '/';
    // RFC 6265 path-match: "/api" matches "/api" and "/api/x", not "/apiv2".
    const pathMatch = parsed.path === cookiePath
      || (parsed.path.startsWith(cookiePath) && (cookiePath.endsWith('/') || parsed.path[cookiePath.length] === '/'));
    if (!pathMatch) return false;
    if (cookie.secure && !parsed.isHttps) return false;
    if (isCookieExpired(cookie, now)) return false;
    return true;
  });
}

export function buildCookieHeader(cookies: StoredCookie[], targetUrl: string): string {
  const matched = matchCookiesForUrl(cookies, targetUrl);
  if (!matched.length) return '';
  return matched.map((c) => `${c.key}=${c.value}`).join('; ');
}

export function mergeCapturedCookies(
  existing: StoredCookie[],
  rawSetCookies: string[],
  targetUrl: string
): StoredCookie[] {
  if (!rawSetCookies.length) return existing;
  const target = extractHostAndPath(targetUrl);
  const fallbackDomain = target?.host || '';
  const next = [...existing];
  const nowIso = new Date().toISOString();

  for (const raw of rawSetCookies) {
    const parsed = parseRawSetCookie(raw, fallbackDomain);
    if (!parsed) continue;
    const { cookie, deleted } = parsed;
    if (!cookie.domain) continue;
    const idx = next.findIndex(
      (c) =>
        normalizeDomain(c.domain) === cookie.domain &&
        (c.path || '/') === (cookie.path || '/') &&
        c.key === cookie.key
    );
    if (deleted) {
      if (idx >= 0) next.splice(idx, 1);
      continue;
    }
    const entry: StoredCookie = {
      id: idx >= 0 ? next[idx].id : uid('ck'),
      ...cookie,
      updatedAt: nowIso,
    };
    if (idx >= 0) next[idx] = entry;
    else next.push(entry);
  }
  return next;
}
