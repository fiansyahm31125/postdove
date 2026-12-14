import type {
  ApiEnvironment,
  ApiRequest,
  EnvironmentVariable,
  TestRun,
  TestRunResultItem,
  TestScenario,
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

  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    throw new Error('CSV needs a header row and at least one scenario row.');
  }
  const headers = splitCsvLine(lines[0]);
  const out: TestScenario[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = splitCsvLine(lines[i]);
    const row: Record<string, string> = {};
    headers.forEach((h, idx) => {
      if (h) row[h] = cells[idx] ?? '';
    });
    const name = (row.name || row.scenario || row.Scenario || `Scenario ${i}`).trim();
    const role = (row.role || row.Role || '').trim() || undefined;
    const expStr = (row.expectedStatus || row.expected_status || row.status || '').trim();
    const expNum = expStr ? Number(expStr) : Number.NaN;
    const variables: Record<string, string> = {};
    for (const [k, v] of Object.entries(row)) {
      if (['name', 'scenario', 'Scenario', 'role', 'Role', 'expectedStatus', 'expected_status', 'status'].includes(k)) {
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
