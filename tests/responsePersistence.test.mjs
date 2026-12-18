import test from 'node:test';
import assert from 'node:assert/strict';
import { hydrateResponsesById, serializeResponsesForWorkspace } from '../frontend/utils/responsePersistence.ts';

function makeResponse(status, timestamp, body = '{}') {
  return {
    status,
    statusText: status === 200 ? 'OK' : 'Unauthorized',
    headers: { 'content-type': 'application/json' },
    cookies: [],
    rawCookies: [],
    body,
    sizeBytes: body.length,
    durationMs: 12,
    finalUrl: 'http://localhost:3430/api/v1/insight/topics',
    timestamp,
    assertionResults: [{ ruleId: 'a1', label: 'Status is 200', passed: status === 200, actual: String(status), expected: '200' }],
  };
}

function makeRequest(id) {
  return { id, folderId: 'col_1', name: `Req ${id}` };
}

test('hydrateResponsesById restores savedResponses and falls back to history for existing workspaces', () => {
  const requests = [makeRequest('r1'), makeRequest('r2')];
  const r1Saved = makeResponse(200, '2026-12-11T04:00:00.000Z', '{"ok":true}');
  const r2HistoryLatest = makeResponse(401, '2026-12-11T03:50:00.000Z', '{"code":401}');
  const r2HistoryOlder = makeResponse(500, '2026-12-11T03:00:00.000Z', '{"code":500}');

  const hydrated = hydrateResponsesById(
    { r1: r1Saved, deleted_req: makeResponse(200, '2026-12-11T04:00:00.000Z') },
    [
      { id: 'h1', requestId: 'r2', response: r2HistoryLatest },
      { id: 'h2', requestId: 'r2', response: r2HistoryOlder },
      { id: 'h3', requestId: 'deleted_req', response: makeResponse(200, '2026-12-11T04:00:00.000Z') },
    ],
    requests,
  );

  assert.deepEqual(Object.keys(hydrated).sort(), ['r1', 'r2']);
  assert.equal(hydrated.r1.status, 200);
  assert.equal(hydrated.r2.status, 401);
  assert.equal(hydrated.r2.assertionResults[0].passed, false);
});

test('hydrateResponsesById prefers whichever response has the newer timestamp', () => {
  const requests = [makeRequest('r1')];
  const olderSaved = makeResponse(500, '2026-12-11T02:00:00.000Z', '{"old":true}');
  const newerHistory = makeResponse(200, '2026-12-11T03:00:00.000Z', '{"new":true}');

  const hydrated = hydrateResponsesById(
    { r1: olderSaved },
    [{ id: 'h1', requestId: 'r1', response: newerHistory }],
    requests,
  );

  assert.equal(hydrated.r1.status, 200);
  assert.equal(hydrated.r1.body, '{"new":true}');
});

test('serializeResponsesForWorkspace prunes deleted requests and truncates oversized bodies', () => {
  const requests = [makeRequest('r1')];
  const serialized = serializeResponsesForWorkspace(
    {
      r1: makeResponse(200, '2026-12-11T04:00:00.000Z', 'x'.repeat(50)),
      r_deleted: makeResponse(200, '2026-12-11T04:00:00.000Z', 'ignored'),
    },
    requests,
    20,
  );

  assert.deepEqual(Object.keys(serialized), ['r1']);
  assert.ok(serialized.r1.body.startsWith('x'.repeat(20)));
  assert.ok(serialized.r1.body.includes('[Truncated persisted response body at 20 chars]'));
});

test('saved history keeps every entry but clips bodies and redacts credentials', async () => {
  const { serializeHistoryForWorkspace } = await import('../frontend/utils/responsePersistence.ts');
  const big = 'x'.repeat(200_000);
  const history = Array.from({ length: 150 }, (_, index) => ({
    id: `h${index}`,
    requestId: 'r1',
    requestName: 'Big',
    method: 'POST',
    resolvedUrl: 'http://localhost/api',
    requestHeaders: { Authorization: 'Bearer secret', 'X-Trace': 'abc' },
    requestBody: big,
    response: makeResponse(200, new Date(2026, 0, 1, 0, 0, index).toISOString(), big),
    environmentName: 'Local',
  }));
  const saved = serializeHistoryForWorkspace(history);
  assert.equal(saved.length, 150);
  assert.equal(saved[0].requestHeaders.Authorization, '[redacted]');
  assert.equal(saved[0].requestHeaders['X-Trace'], 'abc');
  assert.ok(saved[0].response.body.length < 40_000);
  assert.ok(saved[149].response.body.length < 5_000);
  assert.ok(JSON.stringify(saved).length < 10 * 1024 * 1024);
  assert.equal(history[0].requestHeaders.Authorization, 'Bearer secret', 'in-memory history is untouched');
});

test('timestamps from MCP (epoch ms strings) and the Workbench (ISO) both parse', async () => {
  const { timestampMs } = await import('../frontend/utils/responsePersistence.ts');
  assert.equal(timestampMs('1797617806104'), 1797617806104);
  assert.equal(timestampMs('2026-12-18T18:16:46.104Z'), 1797617806104);
  assert.ok(Number.isNaN(timestampMs('')));
});
