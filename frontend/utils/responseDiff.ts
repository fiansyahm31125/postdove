import type { ApiResponse } from '../types/api';

export interface DiffLine {
  kind: 'same' | 'added' | 'removed';
  text: string;
  leftLine?: number;
  rightLine?: number;
}

export interface HeaderDiffItem {
  key: string;
  kind: 'same' | 'added' | 'removed' | 'changed';
  before?: string;
  after?: string;
}

export interface ResponseDiffSummary {
  statusBefore: number;
  statusAfter: number;
  statusChanged: boolean;
  durationDeltaMs: number;
  durationDeltaPct: number | null;
  sizeDeltaBytes: number;
  bodyLines: DiffLine[];
  addedLines: number;
  removedLines: number;
  headerDiffs: HeaderDiffItem[];
  changedHeaderCount: number;
}

function normalizeBodyForDiff(body: string): string {
  if (!body) return '';
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

export function diffTextLines(beforeText: string, afterText: string, maxLines = 400): DiffLine[] {
  const a = beforeText.split('\n').slice(0, maxLines);
  const b = afterText.split('\n').slice(0, maxLines);
  const n = a.length;
  const m = b.length;

  // LCS matrix capped cleanly by maxLines so large payloads stay responsive.
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
    }
  }

  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      lines.push({ kind: 'same', text: a[i], leftLine: i + 1, rightLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push({ kind: 'removed', text: a[i], leftLine: i + 1 });
      i += 1;
    } else {
      lines.push({ kind: 'added', text: b[j], rightLine: j + 1 });
      j += 1;
    }
  }
  while (i < n) {
    lines.push({ kind: 'removed', text: a[i], leftLine: i + 1 });
    i += 1;
  }
  while (j < m) {
    lines.push({ kind: 'added', text: b[j], rightLine: j + 1 });
    j += 1;
  }
  return lines;
}

export function diffHeaders(
  beforeHeaders: Readonly<Record<string, string>> | undefined,
  afterHeaders: Readonly<Record<string, string>> | undefined,
): HeaderDiffItem[] {
  const bMap = beforeHeaders ?? {};
  const aMap = afterHeaders ?? {};
  const keys = Array.from(new Set([...Object.keys(bMap), ...Object.keys(aMap)])).sort((x, y) =>
    x.localeCompare(y),
  );
  const items: HeaderDiffItem[] = [];
  for (const key of keys) {
    const inBefore = Object.prototype.hasOwnProperty.call(bMap, key);
    const inAfter = Object.prototype.hasOwnProperty.call(aMap, key);
    if (inBefore && !inAfter) items.push({ key, kind: 'removed', before: bMap[key] });
    else if (!inBefore && inAfter) items.push({ key, kind: 'added', after: aMap[key] });
    else if (bMap[key] !== aMap[key]) {
      items.push({ key, kind: 'changed', before: bMap[key], after: aMap[key] });
    } else {
      items.push({ key, kind: 'same', before: bMap[key], after: aMap[key] });
    }
  }
  return items;
}

export function compareResponses(before: ApiResponse, after: ApiResponse): ResponseDiffSummary {
  const bodyLines = diffTextLines(normalizeBodyForDiff(before.body), normalizeBodyForDiff(after.body));
  const addedLines = bodyLines.filter((l) => l.kind === 'added').length;
  const removedLines = bodyLines.filter((l) => l.kind === 'removed').length;
  const headerDiffs = diffHeaders(before.headers, after.headers);
  const changedHeaderCount = headerDiffs.filter((h) => h.kind !== 'same').length;
  const durationDeltaMs = Math.round(after.durationMs - before.durationMs);
  const durationDeltaPct =
    before.durationMs > 0 ? Number(((durationDeltaMs / before.durationMs) * 100).toFixed(1)) : null;

  return {
    statusBefore: before.status,
    statusAfter: after.status,
    statusChanged: before.status !== after.status,
    durationDeltaMs,
    durationDeltaPct,
    sizeDeltaBytes: after.sizeBytes - before.sizeBytes,
    bodyLines,
    addedLines,
    removedLines,
    headerDiffs,
    changedHeaderCount,
  };
}
