import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyScenarioToRequest,
  computeTestRunSummary,
  exportScenariosQaCsv,
  exportTestRunCsv,
  mergeScenarioEnvironment,
  parseScenariosFromText,
  upsertScenarioEvidenceImage,
  upsertScenarioEvidenceImages,
} from '../frontend/utils/testScenarios.ts';

test('mergeScenarioEnvironment overlays scenario variables and role without mutating baseEnv', () => {
  const baseEnv = {
    id: 'env_1',
    name: 'Local',
    description: '',
    variables: [
      { id: 'v1', key: 'baseUrl', initialValue: 'http://localhost:3430', currentValue: 'http://localhost:3430', isSecret: false, enabled: true },
      { id: 'v2', key: 'email', initialValue: 'old@demo.com', currentValue: 'old@demo.com', isSecret: false, enabled: true },
    ],
  };
  const scenario = {
    id: 'scn_1',
    folderId: 'col_1',
    name: 'Admin Valid',
    role: 'admin',
    enabled: true,
    variables: { email: 'admin@demo.com', password: 'Secret123!' },
    expectedStatus: 200,
  };

  const merged = mergeScenarioEnvironment(baseEnv, scenario);
  assert.equal(baseEnv.variables[1].currentValue, 'old@demo.com');
  const map = Object.fromEntries(merged.variables.map(v => [v.key, v.currentValue]));
  assert.equal(map.baseUrl, 'http://localhost:3430');
  assert.equal(map.email, 'admin@demo.com');
  assert.equal(map.password, 'Secret123!');
  assert.equal(map.role, 'admin');
});

test('applyScenarioToRequest overrides collection-scoped desktopVariables without mutating original request', () => {
  const req = {
    id: 'req_1',
    folderId: 'col_1',
    name: 'Login',
    collectionProfile: 'Local',
    desktopVariables: [
      { id: 'v1', key: 'email', initialValue: '', currentValue: 'default@demo.com', isSecret: false, enabled: true },
    ],
  };
  const scenario = {
    id: 'scn_2',
    folderId: 'col_1',
    name: 'Wrong Password',
    role: 'staff',
    enabled: true,
    variables: { email: 'staff@demo.com', password: 'wrong' },
  };

  const applied = applyScenarioToRequest(req, scenario);
  assert.equal(req.desktopVariables[0].currentValue, 'default@demo.com');
  const map = Object.fromEntries(applied.desktopVariables.map(v => [v.key, v.currentValue]));
  assert.equal(map.email, 'staff@demo.com');
  assert.equal(map.password, 'wrong');
  assert.equal(map.role, 'staff');
});

test('parseScenariosFromText parses both CSV and JSON arrays cleanly', () => {
  let seq = 0;
  const makeId = () => `scn_${++seq}`;

  const csv = [
    'name,role,email,password,expectedStatus',
    'Admin Valid,admin,admin@demo.com,Secret123!,200',
    'Wrong Password,staff,staff@demo.com,badpass,401',
  ].join('\n');

  const fromCsv = parseScenariosFromText(csv, 'col_1', makeId);
  assert.equal(fromCsv.length, 2);
  assert.equal(fromCsv[0].name, 'Admin Valid');
  assert.equal(fromCsv[0].role, 'admin');
  assert.equal(fromCsv[0].expectedStatus, 200);
  assert.deepEqual(fromCsv[0].variables, { email: 'admin@demo.com', password: 'Secret123!' });

  const json = JSON.stringify([
    { name: 'Guest', role: 'guest', variables: { email: '', password: '' }, expectedStatus: 400 },
  ]);
  const fromJson = parseScenariosFromText(json, 'col_1', makeId);
  assert.equal(fromJson.length, 1);
  assert.equal(fromJson[0].expectedStatus, 400);
});

test('computeTestRunSummary and exportTestRunCsv aggregate TestRail statuses accurately', () => {
  const results = [
    { id: '1', requestId: 'r1', requestName: 'Login', method: 'POST', resolvedUrl: '/login', scenarioName: 'Admin', role: 'admin', status: 'passed', httpStatus: 200, statusText: 'OK', durationMs: 20, sizeBytes: 100, passedCount: 2, failedCount: 0, assertionResults: [] },
    { id: '2', requestId: 'r2', requestName: 'Delete', method: 'DELETE', resolvedUrl: '/users/1', scenarioName: 'Staff', role: 'staff', status: 'failed', httpStatus: 200, statusText: 'OK', durationMs: 40, sizeBytes: 50, passedCount: 0, failedCount: 1, assertionResults: [], comment: 'Expected 403' },
    { id: '3', requestId: 'r3', requestName: 'Profile', method: 'GET', resolvedUrl: '/me', scenarioName: 'Staff', role: 'staff', status: 'blocked', httpStatus: null, statusText: 'Blocked', durationMs: 0, sizeBytes: 0, passedCount: 0, failedCount: 0, assertionResults: [] },
  ];

  const summary = computeTestRunSummary(results);
  assert.equal(summary.total, 3);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.blocked, 1);
  assert.equal(summary.passRate, 33);
  assert.equal(summary.avgLatency, 20);

  const csv = exportTestRunCsv({
    id: 'run_1',
    name: 'Auth Regression',
    folderId: 'col_1',
    createdAt: '2026-12-14T00:00:00Z',
    environmentName: 'Local',
    results,
  });
  assert.ok(csv.includes('Auth Regression,Login,POST,Admin,admin,PASSED,200,20,2,0,'));
  assert.ok(csv.includes('Auth Regression,Delete,DELETE,Staff,staff,FAILED,200,40,0,1,Expected 403'));
});

test('upsertScenarioEvidenceImage keeps strictly 2 slots [before, after] and replaces matching stage', () => {
  const b1 = { id: 'i1', name: 'before-1.png', dataUrl: 'data:image/png;base64,a', addedAt: '1', stage: 'before' };
  const a1 = { id: 'i2', name: 'after-1.png', dataUrl: 'data:image/png;base64,b', addedAt: '2', stage: 'after' };
  const b2 = { id: 'i3', name: 'before-2.png', dataUrl: 'data:image/png;base64,c', addedAt: '3', stage: 'before' };
  const legacyResult = { id: 'i4', name: 'legacy.png', dataUrl: 'data:image/png;base64,d', addedAt: '4', stage: 'result' };

  let list = upsertScenarioEvidenceImage([], a1);
  assert.equal(list.length, 1);
  assert.equal(list[0].stage, 'after');

  list = upsertScenarioEvidenceImage(list, b1);
  assert.equal(list.length, 2);
  assert.equal(list[0].id, 'i1');
  assert.equal(list[1].id, 'i2');

  list = upsertScenarioEvidenceImage(list, b2);
  assert.equal(list.length, 2);
  assert.equal(list[0].id, 'i3');
  assert.equal(list[0].stage, 'before');
  assert.equal(list[1].id, 'i2');

  // Legacy 3-image array normalizes down to strictly 2 [before, after]
  const normalized = upsertScenarioEvidenceImages([], [b1, a1, b2, legacyResult]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].id, 'i3');
  assert.equal(normalized[0].stage, 'before');
  assert.equal(normalized[1].id, 'i4');
  assert.equal(normalized[1].stage, 'after');
});

test('parseScenariosFromText and exportScenariosQaCsv round-trip QA Sheet columns', () => {
  const qaCsv = [
    'Test ID #,Test Date/Time,Platform,Type,Scenario,Description,Expected,Result,Label,Test Note,PIC,Attachment,Comment',
    'L-P02,22-05-2026,InAct Web,Refactor,Add Overtime valid,1. Clock In 2. Clock Out,Data saved completely,Pass,Positive,Check all,Fian,https://drive.google.com/file/1,OK',
  ].join('\n');

  let seq = 0;
  const parsed = parseScenariosFromText(qaCsv, 'col_1', () => `scn_${++seq}`);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].testId, 'L-P02');
  assert.equal(parsed[0].testedAt, '22-05-2026');
  assert.equal(parsed[0].platform, 'InAct Web');
  assert.equal(parsed[0].category, 'Refactor');
  assert.equal(parsed[0].name, 'Add Overtime valid');
  assert.equal(parsed[0].description, '1. Clock In 2. Clock Out');
  assert.equal(parsed[0].expected, 'Data saved completely');
  assert.equal(parsed[0].result, 'passed');
  assert.equal(parsed[0].label, 'Positive');
  assert.equal(parsed[0].testNote, 'Check all');
  assert.equal(parsed[0].pic, 'Fian');
  assert.equal(parsed[0].attachments?.length, 1);
  assert.equal(parsed[0].attachments?.[0].url, 'https://drive.google.com/file/1');
  assert.equal(parsed[0].comment, 'OK');
  assert.deepEqual(parsed[0].variables, {});

  const exported = exportScenariosQaCsv(parsed);
  assert.ok(exported.startsWith('Test ID #,Test Date/Time,Platform,Type,Scenario,Description,Expected,Result,Label,Test Note,PIC,Attachment,Comment'));
  assert.ok(exported.includes('L-P02,22-05-2026,InAct Web,Refactor,Add Overtime valid,1. Clock In 2. Clock Out,Data saved completely,Pass,Positive,Check all,Fian,https://drive.google.com/file/1,OK'));
});
