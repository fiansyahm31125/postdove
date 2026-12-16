import test from 'node:test';
import assert from 'node:assert/strict';
import { duplicateFolderTree, toggleFolderSharingTree } from '../frontend/utils/folderTree.ts';

function makeTree() {
  return [
    { id: 'other', name: 'Inholic File', description: '', lanShared: false },
    { id: 'root', name: 'inholic new', description: '', lanShared: false },
    { id: 'inact', name: 'inact', description: '', desktopParent: 'root', lanShared: false },
    { id: 'easy', name: 'easy', description: '', desktopParent: 'inact', lanShared: false },
    { id: 'hard', name: 'hard', description: '', desktopParent: 'inact', lanShared: false },
    { id: 'medium', name: 'medium', description: '', desktopParent: 'inact', lanShared: false },
    { id: 'insomnia', name: 'insomnia', description: '', desktopParent: 'root', lanShared: false },
  ];
}

function sharedIds(folders) {
  return folders.filter(folder => folder.lanShared).map(folder => folder.id);
}

test('checking a parent checks all descendants across nested levels', () => {
  const result = toggleFolderSharingTree(makeTree(), 'root', new Set());
  assert.equal(result.changed, true);
  assert.equal(result.enabled, true);
  assert.deepEqual(sharedIds(result.folders), ['root', 'inact', 'easy', 'hard', 'medium', 'insomnia']);
});

test('unchecking a checked parent unchecks all unlocked descendants', () => {
  const checkedTree = toggleFolderSharingTree(makeTree(), 'root', new Set()).folders;
  const result = toggleFolderSharingTree(checkedTree, 'root', new Set());
  assert.equal(result.changed, true);
  assert.equal(result.enabled, false);
  assert.deepEqual(sharedIds(result.folders), []);
});

test('checking all direct children auto-checks immediate parent, and completing siblings bubbles to root', () => {
  let state = makeTree();
  state = toggleFolderSharingTree(state, 'easy', new Set()).folders;
  assert.deepEqual(sharedIds(state), ['easy']);

  state = toggleFolderSharingTree(state, 'hard', new Set()).folders;
  assert.deepEqual(sharedIds(state), ['easy', 'hard']);

  // Completing all direct children of `inact` auto-checks `inact`, not `root` (since `insomnia` is unchecked)
  state = toggleFolderSharingTree(state, 'medium', new Set()).folders;
  assert.deepEqual(sharedIds(state), ['inact', 'easy', 'hard', 'medium']);

  // Checking remaining child `insomnia` completes `root` and auto-checks `root`
  state = toggleFolderSharingTree(state, 'insomnia', new Set()).folders;
  assert.deepEqual(sharedIds(state), ['root', 'inact', 'easy', 'hard', 'medium', 'insomnia']);
});

test('clicking a partially selected unchecked parent checks remaining children and bubbles up when grandparent completes', () => {
  let state = makeTree();
  state = toggleFolderSharingTree(state, 'insomnia', new Set()).folders;
  state = toggleFolderSharingTree(state, 'easy', new Set()).folders;
  assert.deepEqual(sharedIds(state), ['easy', 'insomnia']);

  // `inact` is unchecked/indeterminate -> clicking it checks `inact`, `hard`, `medium`, and completes `root`
  const result = toggleFolderSharingTree(state, 'inact', new Set());
  assert.equal(result.enabled, true);
  assert.deepEqual(sharedIds(result.folders), ['root', 'inact', 'easy', 'hard', 'medium', 'insomnia']);
});

test('unchecking one child auto-unchecks unlocked parent and grandparent', () => {
  const checkedTree = toggleFolderSharingTree(makeTree(), 'root', new Set()).folders;
  const result = toggleFolderSharingTree(checkedTree, 'hard', new Set());
  assert.equal(result.enabled, false);
  assert.deepEqual(sharedIds(result.folders), ['easy', 'medium', 'insomnia']);
});

test('locked (Paired) folders are never unchecked directly, via ancestor uncheck, or via child uncheck', () => {
  const checkedTree = toggleFolderSharingTree(makeTree(), 'root', new Set()).folders;
  const locked = new Set(['root', 'hard']);

  // Cannot directly toggle a locked folder
  const direct = toggleFolderSharingTree(checkedTree, 'root', locked);
  assert.equal(direct.changed, false);

  // Unchecking `inact` skips locked `hard` and leaves locked `root` checked
  const uncheckInact = toggleFolderSharingTree(checkedTree, 'inact', locked);
  assert.equal(uncheckInact.changed, true);
  assert.deepEqual(sharedIds(uncheckInact.folders), ['root', 'hard', 'insomnia']);

  // Unchecking `easy` unchecks `inact` (unlocked) while leaving locked `root` and `hard` checked
  const uncheckEasy = toggleFolderSharingTree(checkedTree, 'easy', locked);
  assert.deepEqual(sharedIds(uncheckEasy.folders), ['root', 'hard', 'medium', 'insomnia']);
});

test('canDisable=false blocks disabling while still allowing enabling', () => {
  let state = makeTree();
  const enabled = toggleFolderSharingTree(state, 'easy', new Set(), false);
  assert.equal(enabled.changed, true);
  assert.deepEqual(sharedIds(enabled.folders), ['easy']);

  const blocked = toggleFolderSharingTree(enabled.folders, 'easy', new Set(), false);
  assert.equal(blocked.changed, false);
  assert.deepEqual(sharedIds(blocked.folders), ['easy']);
});

test('duplicateFolderTree clones nested folders, requests, and scenarios with remapped IDs', () => {
  const folders = [
    { id: 'root', name: 'Auth API', lanShared: true },
    { id: 'sub', name: 'Users', desktopParent: 'root', lanShared: true },
    { id: 'other', name: 'Billing' },
  ];
  const requests = [
    { id: 'r1', folderId: 'root', name: 'Login', method: 'POST', url: '/login' },
    { id: 'r2', folderId: 'sub', name: 'List Users', method: 'GET', url: '/users' },
    { id: 'r3', folderId: 'other', name: 'Invoices', method: 'GET', url: '/invoices' },
  ];
  const scenarios = [
    { id: 's1', folderId: 'root', name: 'Admin', enabled: true, variables: {} },
  ];
  let seq = 0;
  const dup = duplicateFolderTree({
    folders,
    requests,
    scenarios,
    sourceFolderId: 'root',
    makeFolderId: () => `col_${++seq}`,
    makeRequestId: () => `req_${++seq}`,
    makeScenarioId: () => `scn_${++seq}`,
  });

  assert.equal(dup.folders.length, 2);
  assert.equal(dup.rootFolder?.name, 'Auth API (Copy)');
  assert.equal(dup.rootFolder?.lanShared, undefined);
  assert.equal(dup.folders[1].desktopParent, dup.rootFolder?.id);
  assert.equal(dup.requests.length, 2);
  assert.equal(dup.requests[0].folderId, dup.rootFolder?.id);
  assert.equal(dup.requests[1].folderId, dup.folders[1].id);
  assert.equal(dup.scenarios.length, 1);
  assert.equal(dup.scenarios[0].folderId, dup.rootFolder?.id);

  // Second copy increments suffix cleanly
  const dup2 = duplicateFolderTree({
    folders: [...folders, ...dup.folders],
    requests: [...requests, ...dup.requests],
    scenarios: [...scenarios, ...dup.scenarios],
    sourceFolderId: 'root',
    makeFolderId: () => `col2_${++seq}`,
    makeRequestId: () => `req2_${++seq}`,
    makeScenarioId: () => `scn2_${++seq}`,
  });
  assert.equal(dup2.rootFolder?.name, 'Auth API (Copy 2)');
});
