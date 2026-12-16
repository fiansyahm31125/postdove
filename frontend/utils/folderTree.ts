import type { ApiRequest, CollectionFolder, TestScenario } from '../types/api';

export const MAX_FOLDER_DEPTH = 32;

export function folderAncestors(id: string, byId: ReadonlyMap<string, CollectionFolder>) {
  const ancestors: CollectionFolder[] = [];
  const seen = new Set([id]);
  let parent = byId.get(id)?.desktopParent;
  while (parent && !seen.has(parent)) {
    const folder = byId.get(parent);
    if (!folder) break;
    ancestors.unshift(folder);
    seen.add(parent);
    parent = folder.desktopParent;
  }
  return ancestors;
}

export type FolderDropPosition = 'before' | 'inside' | 'after';

export function folderSubtree(id: string, byId: ReadonlyMap<string, CollectionFolder>) {
  return new Set([id, ...[...byId.keys()].filter(key => folderAncestors(key, byId).some(folder => folder.id === id))]);
}

/**
 * Toggle sharing on `targetId`, cascading to all unlocked descendants and
 * auto-selecting/deselecting ancestors when their direct children become
 * completely checked or incomplete.
 */
export function toggleFolderSharingTree(
  folders: readonly CollectionFolder[],
  targetId: string,
  lockedFolderIds: ReadonlySet<string>,
  canDisable = true,
): { folders: CollectionFolder[]; changed: boolean; enabled: boolean } {
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  const target = byId.get(targetId);
  if (!target || lockedFolderIds.has(targetId)) {
    return { folders: [...folders], changed: false, enabled: Boolean(target?.lanShared) };
  }

  const nextEnabled = !Boolean(target.lanShared);
  if (!nextEnabled && !canDisable) {
    return { folders: [...folders], changed: false, enabled: true };
  }

  const childrenByParent = new Map<string, CollectionFolder[]>();
  for (const folder of folders) {
    const parentId = folder.desktopParent;
    if (parentId && parentId !== folder.id && byId.has(parentId)) {
      const list = childrenByParent.get(parentId);
      if (list) list.push(folder);
      else childrenByParent.set(parentId, [folder]);
    }
  }

  const nextState = new Map<string, boolean>(
    folders.map(folder => [folder.id, Boolean(folder.lanShared)]),
  );

  // 1. Cascade down through target and all descendants.
  const subtree = folderSubtree(targetId, byId);
  for (const id of subtree) {
    if (nextEnabled) {
      nextState.set(id, true);
    } else if (!lockedFolderIds.has(id)) {
      nextState.set(id, false);
    }
  }

  // 2. Bubble up through ancestors (closest parent first -> root).
  const isCheckedAfter = (id: string) => Boolean(nextState.get(id)) || lockedFolderIds.has(id);
  const ancestors = [...folderAncestors(targetId, byId)].reverse();
  for (const ancestor of ancestors) {
    const directChildren = childrenByParent.get(ancestor.id) ?? [];
    if (directChildren.length === 0) continue;
    const allChildrenChecked = directChildren.every(child => isCheckedAfter(child.id));

    if (nextEnabled) {
      if (allChildrenChecked) {
        nextState.set(ancestor.id, true);
      } else {
        break;
      }
    } else if (!allChildrenChecked) {
      if (!lockedFolderIds.has(ancestor.id) && canDisable) {
        nextState.set(ancestor.id, false);
      }
    }
  }

  let changed = false;
  const updated = folders.map(folder => {
    const desired = nextState.get(folder.id) ?? Boolean(folder.lanShared);
    if (desired === Boolean(folder.lanShared)) return folder;
    changed = true;
    return { ...folder, lanShared: desired };
  });

  return { folders: updated, changed, enabled: nextEnabled };
}

function nextUniqueCopyName(baseName: string, existingNames: ReadonlySet<string>): string {
  const candidate = `${baseName} (Copy)`;
  if (!existingNames.has(candidate)) return candidate;
  let index = 2;
  while (existingNames.has(`${baseName} (Copy ${index})`)) {
    index += 1;
  }
  return `${baseName} (Copy ${index})`;
}

export function duplicateFolderTree(params: {
  folders: readonly CollectionFolder[];
  requests: readonly ApiRequest[];
  scenarios?: readonly TestScenario[];
  sourceFolderId: string;
  customName?: string;
  makeFolderId: () => string;
  makeRequestId: () => string;
  makeScenarioId?: () => string;
}): {
  folders: CollectionFolder[];
  requests: ApiRequest[];
  scenarios: TestScenario[];
  rootFolder?: CollectionFolder;
} {
  const {
    folders,
    requests,
    scenarios = [],
    sourceFolderId,
    customName,
    makeFolderId,
    makeRequestId,
    makeScenarioId = makeRequestId,
  } = params;
  const byId = new Map(folders.map(f => [f.id, f]));
  const source = byId.get(sourceFolderId);
  if (!source) {
    return { folders: [], requests: [], scenarios: [] };
  }

  const subtreeIds = folderSubtree(sourceFolderId, byId);
  // Order parent-before-child using ancestor depth so cloned parents always exist before children.
  const orderedSubtree = folders
    .filter(f => subtreeIds.has(f.id))
    .sort((a, b) => folderAncestors(a.id, byId).length - folderAncestors(b.id, byId).length);

  const idMap = new Map<string, string>();
  for (const folder of orderedSubtree) {
    idMap.set(folder.id, makeFolderId());
  }

  const siblingNames = new Set(
    folders
      .filter(f => f.desktopParent === source.desktopParent)
      .map(f => f.name),
  );
  const rootCopyName = customName?.trim() || nextUniqueCopyName(source.name, siblingNames);

  const clonedFolders: CollectionFolder[] = orderedSubtree.map((folder) => {
    const isRoot = folder.id === sourceFolderId;
    const newId = idMap.get(folder.id)!;
    const newParent = isRoot
      ? folder.desktopParent
      : folder.desktopParent
        ? idMap.get(folder.desktopParent) ?? folder.desktopParent
        : undefined;
    return {
      ...structuredClone(folder),
      id: newId,
      name: isRoot ? rootCopyName : folder.name,
      ...(newParent !== undefined ? { desktopParent: newParent } : { desktopParent: undefined }),
      lanShared: undefined,
    };
  });

  const clonedRequests: ApiRequest[] = requests
    .filter(req => subtreeIds.has(req.folderId))
    .map(req => ({
      ...structuredClone(req),
      id: makeRequestId(),
      folderId: idMap.get(req.folderId)!,
    }));

  const clonedScenarios: TestScenario[] = scenarios
    .filter(scn => subtreeIds.has(scn.folderId))
    .map(scn => ({
      ...structuredClone(scn),
      id: makeScenarioId(),
      folderId: idMap.get(scn.folderId)!,
    }));

  return {
    folders: clonedFolders,
    requests: clonedRequests,
    scenarios: clonedScenarios,
    rootFolder: clonedFolders[0],
  };
}
