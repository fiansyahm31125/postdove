import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOnlineConflict } from '../frontend/utils/onlineConflict.ts';

test('parseOnlineConflict extracts structured remote collaborator conflict metadata', () => {
  const raw = 'ONLINE_CONFLICT:' + JSON.stringify({
    email: 'ardanfahmi19@gmail.com',
    action: 'Edited GET "List Users" (url)',
    updatedAt: 1734400000000,
    canOverwrite: true,
  });

  const parsed = parseOnlineConflict(raw);
  assert.ok(parsed);
  assert.equal(parsed.email, 'ardanfahmi19@gmail.com');
  assert.equal(parsed.action, 'Edited GET "List Users" (url)');
  assert.equal(parsed.canOverwrite, true);
  assert.equal(parseOnlineConflict('DRIVE_FILE_ACCESS: denied'), null);
});
