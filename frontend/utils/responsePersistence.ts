import type { ApiRequest, ApiResponse, HistoryEntry } from '../types/api';

export const MAX_PERSISTED_RESPONSE_BODY_CHARS = 512 * 1024;

/**
 * Epoch milliseconds of a response timestamp. Accepts ISO strings (Workbench,
 * Runner) and epoch-millisecond numbers or numeric strings (MCP history events).
 */
export function timestampMs(value: string | number | undefined | null): number {
  if (value === undefined || value === null || value === '') return Number.NaN;
  if (typeof value === 'number') return value;
  const trimmed = value.trim();
  if (/^\d{10,}$/.test(trimmed)) {
    const numeric = Number(trimmed);
    // 10 digits = seconds, 13 = milliseconds.
    return trimmed.length <= 10 ? numeric * 1000 : numeric;
  }
  return Date.parse(trimmed);
}

function parseResponseTime(response: ApiResponse | undefined): number {
  return timestampMs(response?.timestamp);
}

/**
 * Hydrate the per-request last response map on startup/relogin from persisted
 * `responsesById` with fallback to `history` for existing workspaces.
 */
export function hydrateResponsesById(
  savedResponses: Readonly<Record<string, ApiResponse>> | undefined,
  history: readonly HistoryEntry[],
  requests: readonly ApiRequest[],
): Record<string, ApiResponse> {
  const validIds = new Set(requests.map((req) => req.id));
  const hydrated: Record<string, ApiResponse> = {};

  for (const entry of history) {
    if (!entry?.requestId || !validIds.has(entry.requestId) || !entry.response) continue;
    const existing = hydrated[entry.requestId];
    if (!existing) {
      hydrated[entry.requestId] = entry.response;
      continue;
    }
    const nextTime = parseResponseTime(entry.response);
    const prevTime = parseResponseTime(existing);
    if (Number.isFinite(nextTime) && (!Number.isFinite(prevTime) || nextTime > prevTime)) {
      hydrated[entry.requestId] = entry.response;
    }
  }

  if (savedResponses) {
    for (const [requestId, response] of Object.entries(savedResponses)) {
      if (!validIds.has(requestId) || !response) continue;
      const existing = hydrated[requestId];
      if (!existing) {
        hydrated[requestId] = response;
        continue;
      }
      const savedTime = parseResponseTime(response);
      const historyTime = parseResponseTime(existing);
      if (!Number.isFinite(historyTime) || !Number.isFinite(savedTime) || savedTime >= historyTime) {
        hydrated[requestId] = response;
      }
    }
  }

  return hydrated;
}

/**
 * Filter persisted responses to existing requests and cap oversized bodies so
 * saving to Google Drive remains well within the 24 MiB workspace limit.
 */
export function serializeResponsesForWorkspace(
  responsesById: Readonly<Record<string, ApiResponse>>,
  requests: readonly ApiRequest[],
  maxBodyChars = MAX_PERSISTED_RESPONSE_BODY_CHARS,
): Record<string, ApiResponse> {
  const validIds = new Set(requests.map((req) => req.id));
  const serialized: Record<string, ApiResponse> = {};

  for (const [requestId, response] of Object.entries(responsesById)) {
    if (!validIds.has(requestId) || !response) continue;
    if (typeof response.body === 'string' && response.body.length > maxBodyChars) {
      serialized[requestId] = {
        ...response,
        body: `${response.body.slice(0, maxBodyChars)}\n\n[Truncated persisted response body at ${maxBodyChars} chars]`,
      };
    } else {
      serialized[requestId] = response;
    }
  }

  return serialized;
}

const SECRET_HEADER = /(authorization|cookie|api[-_]?key|token|secret|password)/i;
const HISTORY_RECENT_ENTRIES = 100;
const HISTORY_RECENT_BODY_CHARS = 32 * 1024;
const HISTORY_OLD_BODY_CHARS = 4 * 1024;
const HISTORY_TOTAL_BODY_CHARS = 8 * 1024 * 1024;

function clip(text: string, max: number, budget: { left: number }): string {
  if (!text) return text;
  const allowed = Math.max(0, Math.min(max, budget.left));
  if (allowed === 0) return '[Body not kept in saved history: storage limit reached]';
  if (text.length <= allowed) {
    budget.left -= text.length;
    return text;
  }
  budget.left -= allowed;
  return `${text.slice(0, allowed)}\n\n[Truncated in saved history at ${allowed} chars]`;
}

function redactHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    result[name] = SECRET_HEADER.test(name) && value ? '[redacted]' : value;
  }
  return result;
}

/**
 * The copy of execution history written to the workspace. Every entry is kept
 * (url, status, timing, assertions), but bodies are clipped and, past a total
 * budget, dropped, so history can never push the workspace over Drive's size
 * limit and make every save fail. Credentials in request headers are redacted.
 */
export function serializeHistoryForWorkspace(history: readonly HistoryEntry[]): HistoryEntry[] {
  const budget = { left: HISTORY_TOTAL_BODY_CHARS };
  return history.map((entry, index) => {
    const max = index < HISTORY_RECENT_ENTRIES ? HISTORY_RECENT_BODY_CHARS : HISTORY_OLD_BODY_CHARS;
    const response = entry.response
      ? { ...entry.response, body: clip(entry.response.body ?? '', max, budget) }
      : entry.response;
    return {
      ...entry,
      requestHeaders: redactHeaders(entry.requestHeaders),
      requestBody: clip(entry.requestBody ?? '', max, budget),
      response,
    };
  });
}
