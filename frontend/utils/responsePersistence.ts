import type { ApiRequest, ApiResponse, HistoryEntry } from '../types/api';

export const MAX_PERSISTED_RESPONSE_BODY_CHARS = 512 * 1024;

function parseResponseTime(response: ApiResponse | undefined): number {
  if (!response?.timestamp) return Number.NaN;
  return Date.parse(response.timestamp);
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
