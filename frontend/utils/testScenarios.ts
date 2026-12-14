import type {
  ApiEnvironment,
  ApiRequest,
  EnvironmentVariable,
  TestEvidenceImage,
  TestRun,
  TestRunResultItem,
  TestScenario,
  TestScenarioAttachment,
} from '../types/api';

function scenarioVarsMap(scenario: TestScenario): Record<string, string> {
  const merged: Record<string, string> = {};
  if (scenario.role && scenario.role.trim()) {
    merged.role = scenario.role.trim();
  }
  for (const [k, v] of Object.entries(scenario.variables ?? {})) {
    const trimmed = k.trim();
    if (trimmed) merged[trimmed] = String(v ?? '');
  }
  return merged;
}

/**
 * Overlay a scenario's variables onto an environment without mutating the source environment.
 */
export function mergeScenarioEnvironment(
  baseEnv: ApiEnvironment | undefined,
  scenario: TestScenario | undefined,
): ApiEnvironment | undefined {
  if (!scenario) return baseEnv;
  const overrides = scenarioVarsMap(scenario);
  const entries = Object.entries(overrides);
  if (entries.length === 0) return baseEnv;

  const baseVars: EnvironmentVariable[] = baseEnv ? [...baseEnv.variables] : [];
  for (const [key, value] of entries) {
    const idx = baseVars.findIndex((v) => v.key.trim() === key && v.enabled);
    if (idx >= 0) {
      baseVars[idx] = { ...baseVars[idx], currentValue: value };
    } else {
      baseVars.push({
        id: `scn_var_${key}`,
        key,
        initialValue: value,
        currentValue: value,
        isSecret: false,
        enabled: true,
      });
    }
  }

  return baseEnv
    ? { ...baseEnv, variables: baseVars }
    : {
        id: `scn_env_${scenario.id}`,
        name: `Scenario: ${scenario.name}`,
        description: '',
        variables: baseVars,
      };
}

/**
 * Overlay a scenario's variables onto collection-scoped `desktopVariables` if the request uses one.
 */
export function applyScenarioToRequest(
  request: ApiRequest,
  scenario: TestScenario | undefined,
): ApiRequest {
  if (!scenario || !request.collectionProfile) return request;
  const overrides = scenarioVarsMap(scenario);
  const entries = Object.entries(overrides);
  if (entries.length === 0) return request;

  const vars: EnvironmentVariable[] = [...(request.desktopVariables ?? [])];
  for (const [key, value] of entries) {
    const idx = vars.findIndex((v) => v.key.trim() === key && v.enabled);
    if (idx >= 0) {
      vars[idx] = { ...vars[idx], currentValue: value };
    } else {
      vars.push({
        id: `scn_req_${key}`,
        key,
        initialValue: value,
        currentValue: value,
        isSecret: false,
        enabled: true,
      });
    }
  }
  return { ...request, desktopVariables: vars };
}

export interface TestRunSummary {
  total: number;
  passed: number;
  failed: number;
  blocked: number;
  retest: number;
  untested: number;
  passRate: number;
  passedAssertions: number;
  failedAssertions: number;
  avgLatency: number;
}

export function computeTestRunSummary(results: readonly TestRunResultItem[]): TestRunSummary {
  const total = results.length;
  let passed = 0;
  let failed = 0;
  let blocked = 0;
  let retest = 0;
  let untested = 0;
  let passedAssertions = 0;
  let failedAssertions = 0;
  let totalLatency = 0;

  for (const item of results) {
    if (item.status === 'passed') passed += 1;
    else if (item.status === 'failed') failed += 1;
    else if (item.status === 'blocked') blocked += 1;
    else if (item.status === 'retest') retest += 1;
    else untested += 1;
    passedAssertions += item.passedCount;
    failedAssertions += item.failedCount;
    totalLatency += item.durationMs;
  }

  return {
    total,
    passed,
    failed,
    blocked,
    retest,
    untested,
    passRate: total > 0 ? Math.round((passed / total) * 100) : 0,
    passedAssertions,
    failedAssertions,
    avgLatency: total > 0 ? Math.round(totalLatency / total) : 0,
  };
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * Parse scenarios from JSON array or CSV (header row: name,role,email,password,expectedStatus,...).
 */
export function parseScenariosFromText(
  raw: string,
  folderId: string,
  makeId: () => string,
): TestScenario[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error('JSON scenarios must be an array.');
    }
    const out: TestScenario[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const name = String(obj.name ?? '').trim();
      if (!name) continue;
      const vars: Record<string, string> = {};
      if (obj.variables && typeof obj.variables === 'object' && !Array.isArray(obj.variables)) {
        for (const [k, v] of Object.entries(obj.variables as Record<string, unknown>)) {
          if (k.trim()) vars[k.trim()] = String(v ?? '');
        }
      }
      for (const [k, v] of Object.entries(obj)) {
        if (['id', 'folderId', 'name', 'role', 'enabled', 'variables', 'expectedStatus', 'tags'].includes(k)) {
          continue;
        }
        if (k.trim() && v !== undefined && v !== null) {
          vars[k.trim()] = String(v);
        }
      }
      const role = typeof obj.role === 'string' ? obj.role.trim() : undefined;
      const expRaw = obj.expectedStatus;
      const expNum = typeof expRaw === 'number' ? expRaw : Number(expRaw);
      out.push({
        id: makeId(),
        folderId,
        name,
        ...(role ? { role } : {}),
        enabled: obj.enabled !== false,
        variables: vars,
        ...(Number.isFinite(expNum) && expNum > 0 ? { expectedStatus: expNum } : {}),
      });
    }
    return out;
  }

  const parseResultStatus = (val: string | undefined): TestScenario['result'] => {
    const low = (val ?? '').trim().toLowerCase();
    if (low === 'pass' || low === 'passed') return 'passed';
    if (low === 'fail' || low === 'failed') return 'failed';
    if (low === 'blocked') return 'blocked';
    if (low === 'retest') return 'retest';
    if (low === 'untested') return 'untested';
    return undefined;
  };

  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    throw new Error('CSV needs a header row and at least one scenario row.');
  }
  const headers = splitCsvLine(lines[0]);
  const reservedKeys = new Set([
    'name', 'scenario', 'role', 'expectedstatus', 'expected_status', 'status',
    'testid', 'test id #', 'test id', 'testedat', 'test date/time', 'date',
    'platform', 'jenis', 'category', 'type', 'description', 'expected', 'result', 'label',
    'testnote', 'test note', 'pic', 'attachment', 'comment',
  ]);
  const out: TestScenario[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = splitCsvLine(lines[i]);
    const row: Record<string, string> = {};
    const rowLower: Record<string, string> = {};
    headers.forEach((h, idx) => {
      if (h) {
        row[h] = cells[idx] ?? '';
        rowLower[h.trim().toLowerCase()] = cells[idx] ?? '';
      }
    });
    const name = (rowLower.name || rowLower.scenario || `Scenario ${i}`).trim();
    const role = (rowLower.role || '').trim() || undefined;
    const expStr = (rowLower.expectedstatus || rowLower.expected_status || rowLower.status || '').trim();
    const expNum = expStr ? Number(expStr) : Number.NaN;
    const testId = (rowLower['test id #'] || rowLower['test id'] || rowLower.testid || '').trim() || undefined;
    const testedAt = (rowLower['test date/time'] || rowLower.testedat || rowLower.date || '').trim() || undefined;
    const platform = (rowLower.platform || '').trim() || undefined;
    const category = (rowLower.jenis || rowLower.category || rowLower.type || '').trim() || undefined;
    const description = (rowLower.description || '').trim() || undefined;
    const expected = (rowLower.expected || '').trim() || undefined;
    const result = parseResultStatus(rowLower.result);
    const label = (rowLower.label || '').trim() || undefined;
    const testNote = (rowLower['test note'] || rowLower.testnote || '').trim() || undefined;
    const pic = (rowLower.pic || '').trim() || undefined;
    const comment = (rowLower.comment || '').trim() || undefined;
    const attachmentRaw = (rowLower.attachment || '').trim();
    const attachments: TestScenarioAttachment[] | undefined = attachmentRaw
      ? attachmentRaw
          .split('|')
          .map((part) => part.trim())
          .filter(Boolean)
          .map((part, idx) => {
            const isUrl = /^https?:\/\//i.test(part);
            return {
              id: `att_csv_${i}_${idx}`,
              name: isUrl ? part.replace(/^https?:\/\//i, '').slice(0, 60) : part,
              kind: 'link' as const,
              ...(isUrl ? { url: part } : {}),
              addedAt: new Date().toISOString(),
            };
          })
      : undefined;

    const variables: Record<string, string> = {};
    for (const [k, v] of Object.entries(row)) {
      if (reservedKeys.has(k.trim().toLowerCase())) {
        continue;
      }
      variables[k] = v;
    }
    out.push({
      id: makeId(),
      folderId,
      name,
      ...(role ? { role } : {}),
      enabled: true,
      variables,
      ...(Number.isFinite(expNum) && expNum > 0 ? { expectedStatus: expNum } : {}),
      ...(testId ? { testId } : {}),
      ...(testedAt ? { testedAt } : {}),
      ...(platform ? { platform } : {}),
      ...(category ? { category } : {}),
      ...(description ? { description } : {}),
      ...(expected ? { expected } : {}),
      ...(result ? { result } : {}),
      ...(label ? { label } : {}),
      ...(testNote ? { testNote } : {}),
      ...(pic ? { pic } : {}),
      ...(comment ? { comment } : {}),
      ...(attachments?.length ? { attachments } : {}),
    });
  }
  return out;
}

function csvCell(value: string | number | undefined): string {
  const str = String(value ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function exportTestRunCsv(run: TestRun): string {
  const header = ['Run', 'Endpoint', 'Method', 'Scenario', 'Role', 'Status', 'HTTP Status', 'Duration (ms)', 'Passed Assertions', 'Failed Assertions', 'Comment'];
  const rows = run.results.map((r) => [
    csvCell(run.name),
    csvCell(r.requestName),
    csvCell(r.method),
    csvCell(r.scenarioName ?? 'Default'),
    csvCell(r.role ?? ''),
    csvCell(r.status.toUpperCase()),
    csvCell(r.httpStatus ?? ''),
    csvCell(r.durationMs),
    csvCell(r.passedCount),
    csvCell(r.failedCount),
    csvCell(r.comment ?? r.error ?? ''),
  ]);
  return [header.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

const QA_RESULT_LABEL: Record<string, string> = {
  passed: 'Pass',
  failed: 'Fail',
  blocked: 'Blocked',
  retest: 'Retest',
  untested: 'Untested',
};

export function exportScenariosQaCsv(scenarios: readonly TestScenario[]): string {
  const header = [
    'Test ID #',
    'Test Date/Time',
    'Platform',
    'Jenis',
    'Scenario',
    'Description',
    'Expected',
    'Result',
    'Label',
    'Test Note',
    'PIC',
    'Attachment',
    'Comment',
  ];
  const rows = scenarios.map((s) => {
    const imgs = upsertScenarioEvidenceImages([], s.evidenceImages ?? []);
    const imgParts = imgs.map((img) => `${normalizeEvidenceStage(img.stage).toUpperCase()}: ${img.name}`);
    const attParts = (s.attachments ?? []).map((att) => (att.kind === 'link' && att.url ? att.url : att.name));
    const attachmentText = [...imgParts, ...attParts].join(' | ');
    return [
      csvCell(s.testId ?? ''),
      csvCell(s.testedAt ?? ''),
      csvCell(s.platform ?? ''),
      csvCell(s.category ?? ''),
      csvCell(s.name),
      csvCell(s.description ?? ''),
      csvCell(s.expected ?? ''),
      csvCell(s.result ? QA_RESULT_LABEL[s.result] ?? s.result : ''),
      csvCell(s.label ?? ''),
      csvCell(s.testNote ?? ''),
      csvCell(s.pic ?? ''),
      csvCell(attachmentText),
      csvCell(s.comment ?? ''),
    ];
  });
  return [header.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

export function normalizeEvidenceStage(stage?: TestEvidenceImage['stage']): 'before' | 'after' {
  return stage === 'before' ? 'before' : 'after';
}

/**
 * Maintain strictly at most 2 evidence slots: [before?, after?].
 * Attaching a 'before' image replaces any previous 'before' image;
 * attaching an 'after' (or legacy 'result'/undefined) image replaces any previous 'after' image.
 */
export function upsertScenarioEvidenceImage(
  existing: readonly TestEvidenceImage[] | undefined,
  incoming: TestEvidenceImage,
): TestEvidenceImage[] {
  const slot = normalizeEvidenceStage(incoming.stage);
  const normalizedIncoming: TestEvidenceImage = { ...incoming, stage: slot };
  let before: TestEvidenceImage | undefined;
  let after: TestEvidenceImage | undefined;

  for (const img of existing ?? []) {
    if (normalizeEvidenceStage(img.stage) === 'before') {
      before = { ...img, stage: 'before' };
    } else {
      after = { ...img, stage: 'after' };
    }
  }

  if (slot === 'before') {
    before = normalizedIncoming;
  } else {
    after = normalizedIncoming;
  }

  const out: TestEvidenceImage[] = [];
  if (before) out.push(before);
  if (after) out.push(after);
  return out;
}

export function upsertScenarioEvidenceImages(
  existing: readonly TestEvidenceImage[] | undefined,
  incomingList: readonly TestEvidenceImage[],
): TestEvidenceImage[] {
  let acc = existing ? [...existing] : [];
  for (const img of incomingList) {
    acc = upsertScenarioEvidenceImage(acc, img);
  }
  return acc;
}
