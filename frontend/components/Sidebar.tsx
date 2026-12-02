import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileUp,
  Folder,
  FolderOpen,
  FolderPlus,
  Import,
  Network,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { ApiRequest, CollectionFolder, HttpMethod } from '../types/api';
import { folderAncestors } from '../utils/folderTree';
import { METHOD_STYLES, MethodBadge } from './MethodBadge';
import { SharedWorkspace, type SharedSnapshot } from './LanPanel';

interface SidebarProps {
  folders: CollectionFolder[];
  requests: ApiRequest[];
  activeRequestId: string | null;
  dirtyRequestIds: Set<string>;
  onSelectRequest: (id: string) => void;
  onCreateRequest: (folderId: string) => void;
  onDuplicateRequest: (id: string) => void;
  onDeleteRequest: (id: string) => void;
  onCreateFolder: (name: string, parent?: string) => boolean;
  onDeleteFolder: (id: string) => void;
  onReorderFolder: (sourceId: string, targetId: string) => void;
  onToggleFolderSharing?: (folder: CollectionFolder) => void;
  lanSharing: boolean;
  lockedFolderIds: ReadonlySet<string>;
  sharingStatusUnavailable: boolean;
  sharedSnapshot?: SharedSnapshot;
  onlineSnapshot?: SharedSnapshot;
  onOpenOnlineRequest: (id: string) => void;
  onOpenImportCurl: () => void;
  onImportPostman?: () => void;
  onOpenFolder: (id: string) => void;
  onExportPostman?: (id: string) => void;
  width: number;
  isOverlay?: boolean;
  onCloseOverlay?: () => void;
}

export function Sidebar({
  folders,
  requests,
  activeRequestId,
  dirtyRequestIds,
  onSelectRequest,
  onCreateRequest,
  onDuplicateRequest,
  onDeleteRequest,
  onCreateFolder,
  onDeleteFolder,
  onReorderFolder,
  onToggleFolderSharing,
  lanSharing,
  lockedFolderIds,
  sharingStatusUnavailable,
  sharedSnapshot,
  onlineSnapshot,
  onOpenOnlineRequest,
  onOpenImportCurl,
  onImportPostman,
  onOpenFolder,
  onExportPostman,
  width,
  isOverlay = false,
  onCloseOverlay,
}: SidebarProps) {
  const [search, setSearch] = useState('');
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const [folderTarget, setFolderTarget] = useState<{ parent?: string }>();
  const [newFolderName, setNewFolderName] = useState('');
  const [draggingFolderId, setDraggingFolderId] = useState<string | null>(null);

  const toggleFolder = (folderId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  };

  const treeFolders = useMemo(() => [
    ...folders,
    ...(onlineSnapshot?.folders ?? []).map(folder => ({
      ...folder, desktopParent: folder.desktopParent ?? undefined, description: '', online: true as const,
    })),
  ], [folders, onlineSnapshot]);
  const filteredRequests = useMemo(() => {
    const all = [...requests, ...(onlineSnapshot?.requests ?? [])];
    const q = search.trim().toLowerCase();
    if (!q) return all;
    return all.filter(request => [request.name, request.url, request.method]
      .some(value => value.toLowerCase().includes(q)));
  }, [requests, onlineSnapshot, search]);

  const requestsByFolder = useMemo(() => {
    const map = new Map<string, (typeof filteredRequests)[number][]>();
    for (const request of filteredRequests) {
      const list = map.get(request.folderId);
      if (list) list.push(request);
      else map.set(request.folderId, [request]);
    }
    return map;
  }, [filteredRequests]);

  const byId = useMemo(() => new Map(treeFolders.map(folder => [folder.id, folder])), [treeFolders]);
  const visibleIds = new Set(filteredRequests.flatMap(request => [
    request.folderId, ...folderAncestors(request.folderId, byId).map(folder => folder.id),
  ]));

  const handleConfirmFolder = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFolderName.trim();
    if (trimmed && onCreateFolder(trimmed, folderTarget?.parent)) {
      const parent = folderTarget?.parent;
      if (parent) {
        setCollapsedIds(previous => {
          const next = new Set(previous);
          next.delete(parent);
          return next;
        });
        setSearch('');
      }
      setNewFolderName('');
      setFolderTarget(undefined);
    }
  };

  function renderFolder(folder: typeof treeFolders[number], depth: number) {
    const folderRequests = requestsByFolder.get(folder.id) ?? [];
    const children = treeFolders.filter(item => item.desktopParent === folder.id);
    const isOnline = 'online' in folder;
    const isCollapsed = collapsedIds.has(folder.id) && !search.trim();
    const isDragging = draggingFolderId === folder.id;
    const canDrag = !isOnline;
    const canDrop = !isOnline && draggingFolderId !== folder.id && (() => {
      const dragged = draggingFolderId ? byId.get(draggingFolderId) : undefined;
      return Boolean(dragged && !('online' in dragged) && dragged.desktopParent === folder.desktopParent);
    })();

    if (search.trim() && !visibleIds.has(folder.id)) {
      return null;
    }

    return (
      <div key={folder.id} className="mb-1">
        {/* Folder Row */}
        <div
          draggable={canDrag}
          onDragStart={(event) => {
            if (!canDrag) { event.preventDefault(); return; }
            setDraggingFolderId(folder.id);
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', folder.id);
          }}
          onDragEnd={() => setDraggingFolderId(null)}
          onDragOver={(event) => {
            if (!canDrop) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
          }}
          onDrop={(event) => {
            if (!canDrop || !draggingFolderId) return;
            event.preventDefault();
            onReorderFolder(draggingFolderId, folder.id);
            setDraggingFolderId(null);
          }}
          className={`group flex items-center gap-1.5 h-[28px] px-2 hover:bg-ui-elevated transition-colors ${
            isDragging ? 'opacity-40' : ''
          } ${canDrop ? 'outline outline-1 -outline-offset-1 outline-ui-accent/70' : ''}`}
          style={{ paddingLeft: 8 + Math.min(depth, 9) * 12 }}
        >
          <button type="button" onClick={() => toggleFolder(folder.id)}
            aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${folder.name}`}
            aria-expanded={!isCollapsed} className="shrink-0 text-ui-muted hover:text-ui-ink">
            {isCollapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
          <button type="button" onClick={() => isOnline ? toggleFolder(folder.id) : onOpenFolder(folder.id)}
            title={isOnline ? `Shared online${folder.sharedBy ? ` by ${folder.sharedBy}` : ''}` : `Edit variables for ${folder.name}`}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12px] font-medium text-ui-ink">
            {isCollapsed ? <Folder className="w-3.5 h-3.5 shrink-0 text-ui-secondary" />
              : <FolderOpen className="w-3.5 h-3.5 shrink-0 text-ui-secondary" />}
            <span className="truncate">{folder.name}</span>
            {isOnline && <span className="shrink-0 text-[10px] text-ui-green">Online</span>}
          </button>
          {!isOnline && onToggleFolderSharing && <button
            type="button"
            aria-label={`Sharing for ${folder.name}`}
            aria-pressed={Boolean(folder.lanShared) || lockedFolderIds.has(folder.id)}
            disabled={lockedFolderIds.has(folder.id) || (Boolean(folder.lanShared) && sharingStatusUnavailable)}
            title={folder.lanShared ? (lanSharing ? 'Online on LAN · Click to stop sharing' : 'Sharing enabled · Start LAN Sharing to go online') : 'Share this folder over LAN'}
            onClick={() => onToggleFolderSharing(folder)}
            className={`shrink-0 cursor-pointer rounded p-0.5 hover:bg-ui-border focus-visible:outline-ui-accent disabled:cursor-not-allowed ${
              (lockedFolderIds.has(folder.id) || (folder.lanShared && lanSharing)) ? 'text-ui-green' : folder.lanShared ? 'text-ui-accent' : 'text-ui-muted hover:text-ui-ink'
            }`}
          >
            <Network className="h-3.5 w-3.5" aria-hidden="true" />
          </button>}
          <span className="font-mono text-[10px] text-ui-muted tabular-nums group-hover:hidden">
            {folderRequests.length}
          </span>
          {!isOnline && <div
            className="hidden group-hover:flex group-focus-within:flex items-center gap-0.5 shrink-0"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => onCreateRequest(folder.id)}
              title="Add request to folder"
              className="p-0.5 rounded-[3px] text-ui-secondary hover:text-ui-ink hover:bg-ui-border cursor-pointer"
            >
              <Plus className="w-3 h-3" />
            </button>
            <button
              type="button"
              title="Add subfolder"
              aria-label={`Add subfolder to ${folder.name}`}
              onClick={() => { setNewFolderName(''); setFolderTarget({ parent: folder.id }); }}
              className="p-0.5 rounded-[3px] text-ui-secondary hover:text-ui-ink hover:bg-ui-border cursor-pointer"
            >
              <FolderPlus className="w-3 h-3" />
            </button>
            {onExportPostman && <button type="button" title="Export Postman collection" aria-label={`Export ${folder.name}`}
              className="p-0.5 rounded-[3px] text-ui-secondary hover:text-ui-ink hover:bg-ui-border cursor-pointer" onClick={() => onExportPostman(folder.id)}>
              <Download className="w-3 h-3" />
            </button>}

            {folders.length > 1 && (
              <button
                type="button"
                onClick={() => onDeleteFolder(folder.id)}
                title="Delete folder"
                className="p-0.5 rounded-[3px] text-ui-secondary hover:text-ui-danger hover:bg-ui-border cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            )}
          </div>}
        </div>

        {/* Request Rows */}
        {!isCollapsed && (
          <div>
            {children.map(child => renderFolder(child, depth + 1))}
            {folderRequests.length === 0 && children.length === 0 ? (
              <div className="pr-2 py-1 text-[11px] text-ui-muted" style={{ paddingLeft: 32 + Math.min(depth, 9) * 12 }}>
                {folder.desktopParent ? 'Empty folder' : 'Empty collection'}
              </div>
            ) : (
              folderRequests.map((req) => {
                const isActive = req.id === activeRequestId;
                const method = req.method.toUpperCase() as HttpMethod;
                const isDirty = dirtyRequestIds.has(req.id);
                return (
                  <div
                    key={req.id}
                    style={{ paddingLeft: 24 + Math.min(depth, 9) * 12 }}
                    className={`group relative flex items-center gap-2 h-[28px] pl-6 pr-2 cursor-pointer transition-colors ${
                      isActive
                        ? 'bg-ui-elevated text-ui-ink'
                        : 'text-ui-secondary hover:bg-ui-elevated/60 hover:text-ui-ink'
                    }`}
                  >
                    {isActive && (
                      <span
                        aria-hidden="true"
                        className="absolute left-0 top-0 bottom-0 w-[2px] bg-ui-accent"
                      />
                    )}
                    <button type="button" title={isOnline ? 'Open shared request' : undefined}
                      className="flex min-w-0 flex-1 items-center gap-2 self-stretch text-left"
                      onClick={() => {
                        if (isOnline) onOpenOnlineRequest(req.id);
                        else onSelectRequest(req.id);
                        if (isOverlay && onCloseOverlay) onCloseOverlay();
                      }}>
                      {Object.hasOwn(METHOD_STYLES, method) ? <MethodBadge method={method} compact />
                        : <span className="font-mono text-[10px]">{req.method}</span>}
                      <span className="text-[12px] truncate flex-1">{req.name}</span>
                    </button>
                    {isDirty && (
                      <span
                        title="Unsaved changes"
                        className="w-1.5 h-1.5 rounded-full bg-ui-accent shrink-0 group-hover:hidden"
                      />
                    )}
                    {!isOnline && <div
                      className="hidden group-hover:flex items-center gap-0.5 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        onClick={() => onDuplicateRequest(req.id)}
                        title="Duplicate request"
                        className="p-0.5 rounded-[3px] text-ui-secondary hover:text-ui-ink hover:bg-ui-border cursor-pointer"
                      >
                        <Copy className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteRequest(req.id)}
                        title="Delete request"
                        className="p-0.5 rounded-[3px] text-ui-secondary hover:text-ui-danger hover:bg-ui-border cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>}
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <aside
      style={isOverlay ? undefined : { width }}
      className={`flex flex-col h-full bg-ui-surface border-r border-ui-border select-none shrink-0 ${
        isOverlay ? 'w-[280px] ide-shadow' : ''
      }`}
    >
      {/* Sidebar Header */}
      <div className="flex items-center justify-between px-3 h-[38px] border-b border-ui-border shrink-0">
        <span className="text-[12px] font-semibold text-ui-ink tracking-[-0.01em]">
          Collections
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onCreateRequest(folders[0]?.id || 'col_payments')}
            title="New Request"
            className="p-1 rounded-[4px] text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => { setNewFolderName(''); setFolderTarget(folderTarget && !folderTarget.parent ? undefined : {}); }}
            title="New Collection"
            className="p-1 rounded-[4px] text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated transition-colors cursor-pointer"
          >
            <FolderPlus className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onOpenImportCurl}
            title="Import cURL"
            className="p-1 rounded-[4px] text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated transition-colors cursor-pointer"
          >
            <Import className="w-3.5 h-3.5" />
          </button>
          {onImportPostman && (
            <button
              type="button"
              onClick={onImportPostman}
              title="Import from Postman"
              aria-label="Import from Postman"
              className="p-1 rounded-[4px] text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated transition-colors cursor-pointer"
            >
              <FileUp className="w-3.5 h-3.5" />
            </button>
          )}
          {isOverlay && onCloseOverlay && (
            <button
              type="button"
              onClick={onCloseOverlay}
              title="Close sidebar"
              className="p-1 rounded-[4px] text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
      </div>
      </div>

      {/* Filter Input */}
      <div className="p-2 border-b border-ui-border shrink-0">
        <div className="relative flex items-center">
          <Search className="w-3.5 h-3.5 text-ui-muted absolute left-2.5 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter endpoints..."
            className="w-full h-[28px] pl-8 pr-6 bg-ui-canvas border border-ui-border rounded-[4px] text-[12px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent transition-colors"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label="Clear filter"
              className="absolute right-1.5 p-0.5 text-ui-muted hover:text-ui-ink cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        {folderTarget && (
          <form onSubmit={handleConfirmFolder} className="mt-2">
            <label htmlFor={isOverlay ? 'overlay-folder-name' : 'folder-name'} className="block truncate text-[11px] text-ui-secondary">
              {folderTarget.parent ? `New folder in ${byId.get(folderTarget.parent)?.name}` : 'New collection'}
            </label>
            <div className="mt-1 flex items-center gap-1">
              <input
                type="text"
                id={isOverlay ? 'overlay-folder-name' : 'folder-name'}
                autoFocus
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                placeholder="Folder name..."
                className="min-w-0 flex-1 h-[26px] px-2 bg-ui-canvas border border-ui-accent rounded-[4px] text-[12px] text-ui-ink placeholder-ui-muted focus:outline-none"
              />
              <button
                type="submit"
                className="h-[26px] px-2 bg-ui-accent text-white text-[11px] font-semibold rounded-[4px] hover:bg-ui-accent-hover cursor-pointer"
              >
                Add
              </button>
              <button type="button" aria-label="Cancel folder creation" onClick={() => setFolderTarget(undefined)}
                className="p-1 text-ui-secondary hover:text-ui-ink"><X className="h-3 w-3" /></button>
            </div>
          </form>
        )}
      </div>

      {/* Collection Tree */}
      <div className="flex-1 overflow-y-auto py-1.5">
        {treeFolders.filter(folder => !folder.desktopParent || !byId.has(folder.desktopParent)).map(folder => renderFolder(folder, 0))}
        {sharedSnapshot && !search.trim() && <SharedWorkspace snapshot={sharedSnapshot} compact />}

        {filteredRequests.length === 0 && search.trim() && (
          <div className="px-3 py-8 text-center">
            <p className="text-[12px] text-ui-secondary">No matching endpoints</p>
            <button
              type="button"
              onClick={() => setSearch('')}
              className="mt-2 text-[11px] text-ui-accent hover:underline cursor-pointer"
            >
              Clear search
            </button>
          </div>
        )}
      </div>

      {/* Footer Quick Action */}
      <div className="p-2 border-t border-ui-border shrink-0 space-y-1.5">
        {onImportPostman && (
          <button
            type="button"
            onClick={onImportPostman}
            className="w-full flex items-center justify-center gap-1.5 h-[28px] bg-ui-elevated hover:bg-ui-hover border border-ui-border rounded-[4px] text-[12px] font-medium text-ui-ink transition-colors cursor-pointer whitespace-nowrap"
          >
            <FileUp className="w-3.5 h-3.5 text-ui-accent" />
            Import from Postman
          </button>
        )}
        <button
          type="button"
          onClick={onOpenImportCurl}
          className="w-full flex items-center justify-center gap-1.5 h-[28px] bg-ui-elevated hover:bg-ui-hover border border-ui-border rounded-[4px] text-[12px] font-medium text-ui-ink transition-colors cursor-pointer whitespace-nowrap"
        >
          <Import className="w-3.5 h-3.5 text-ui-secondary" />
          Import cURL Command
        </button>
      </div>
    </aside>
  );
}
