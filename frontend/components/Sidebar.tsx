import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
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
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { ApiRequest, CollectionFolder, HttpMethod } from '../types/api';
import { folderAncestors, folderSubtree, type FolderDropPosition } from '../utils/folderTree';
import { METHOD_STYLES, MethodBadge } from './MethodBadge';
import { SharedWorkspace, type SharedSnapshot } from './LanPanel';

const COLLAPSED_FOLDERS_KEY = 'postdove.sidebar.collapsedFolders';

interface SidebarProps {
  folders: CollectionFolder[];
  requests: ApiRequest[];
  activeRequestId: string | null;
  dirtyRequestIds: Set<string>;
  onSelectRequest: (id: string) => void;
  onCreateRequest: (folderId: string) => void;
  onRenameRequest?: (id: string, name: string) => boolean;
  onDuplicateRequest: (id: string) => void;
  onDeleteRequest: (id: string) => void;
  onCreateFolder: (name: string, parent?: string) => boolean;
  onRenameFolder?: (id: string, name: string) => boolean;
  onDuplicateFolder?: (id: string) => void;
  onDeleteFolder: (id: string) => void;
  onReorderFolder: (sourceId: string, targetId: string | null, position: FolderDropPosition) => void;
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
  onRenameRequest,
  onDuplicateRequest,
  onDeleteRequest,
  onCreateFolder,
  onRenameFolder,
  onDuplicateFolder,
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
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => {
    try {
      const raw = window.localStorage.getItem(COLLAPSED_FOLDERS_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []);
    } catch {
      return new Set();
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(COLLAPSED_FOLDERS_KEY, JSON.stringify([...collapsedIds]));
    } catch {
      // ignore storage errors
    }
  }, [collapsedIds]);
  const [folderTarget, setFolderTarget] = useState<{ parent?: string }>();
  const [newFolderName, setNewFolderName] = useState('');
  const [renameTarget, setRenameTarget] = useState<{ id: string; name: string }>();
  const [editingRequest, setEditingRequest] = useState<{ id: string; name: string } | null>(null);
  type DropTarget = { id: string | null; position: FolderDropPosition };
  const [draggingFolderId, setDraggingFolderId] = useState<string>();
  const [dropTarget, setDropTarget] = useState<DropTarget>();
  const tree = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const suppressClick = useRef(false);
  const gesture = useRef<{
    id: string; pointer: number; x: number; y: number; startX: number; startY: number;
    offsetX: number; offsetY: number; active: boolean; frame: number; excluded: Set<string>;
  } | null>(null);

  function targetAt(x: number, y: number, excluded: ReadonlySet<string>): DropTarget | undefined {
    const hit = document.elementFromPoint(x, y);
    if (!hit || !tree.current?.contains(hit)) return;
    if (hit.closest('[data-root-drop]')) return { id: null, position: 'after' };
    const row = hit.closest<HTMLElement>('[data-folder-drop]');
    const id = row?.dataset.folderDrop;
    if (!row || !id || excluded.has(id)) return;
    const bounds = row.getBoundingClientRect();
    const offset = (y - bounds.top) / bounds.height;
    return { id, position: offset < 0.28 ? 'before' : offset > 0.72 ? 'after' : 'inside' };
  }

  function drawDrag() {
    const drag = gesture.current;
    const list = tree.current;
    if (!drag?.active || !list) return;
    const bounds = list.getBoundingClientRect();
    if (drag.x >= bounds.left && drag.x <= bounds.right && drag.y >= bounds.top && drag.y <= bounds.bottom) {
      const zone = Math.min(42, bounds.height / 3);
      const edge = Math.max(0, zone - (bounds.bottom - drag.y)) - Math.max(0, zone - (drag.y - bounds.top));
      if (edge) list.scrollTop += edge / 4;
    }
    if (preview.current) {
      preview.current.style.transform = `translate3d(${drag.x - drag.offsetX}px, ${drag.y - drag.offsetY}px, 0)`;
      preview.current.style.visibility = 'visible';
    }
    const target = targetAt(drag.x, drag.y, drag.excluded);
    setDropTarget(current => current?.id === target?.id && current?.position === target?.position ? current : target);
    drag.frame = requestAnimationFrame(drawDrag);
  }

  function cancelDrag() {
    if (gesture.current) cancelAnimationFrame(gesture.current.frame);
    gesture.current = null;
    setDraggingFolderId(undefined);
    setDropTarget(undefined);
  }

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && gesture.current?.active) {
        event.preventDefault();
        cancelDrag();
      }
    };
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', cancelDrag);
    return () => {
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', cancelDrag);
      if (gesture.current) cancelAnimationFrame(gesture.current.frame);
    };
  }, []);

  function movePointer(event: PointerEvent<HTMLDivElement>) {
    const drag = gesture.current;
    if (!drag || drag.pointer !== event.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (drag.active || Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < 5) return;
    drag.active = true;
    suppressClick.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDraggingFolderId(drag.id);
    drag.frame = requestAnimationFrame(drawDrag);
  }

  function dropPointer(event: PointerEvent<HTMLDivElement>) {
    const drag = gesture.current;
    if (!drag || drag.pointer !== event.pointerId) return;
    const target = drag.active ? targetAt(event.clientX, event.clientY, drag.excluded) : undefined;
    cancelDrag();
    if (!target) return;
    onReorderFolder(drag.id, target.id, target.position);
    if (target.position === 'inside' && target.id) {
      setCollapsedIds(current => new Set([...current].filter(id => id !== target.id)));
    }
  }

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
    const position = dropTarget?.id === folder.id ? dropTarget.position : undefined;

    if (search.trim() && !visibleIds.has(folder.id)) {
      return null;
    }

    return (
      <div key={folder.id} className="mb-1">
        {/* Folder Row */}
        <div
          data-folder-drop={canDrag ? folder.id : undefined}
          onPointerDown={event => {
            if (!canDrag || !event.isPrimary || event.button !== 0) return;
            if ((event.target as Element).closest('button:not([data-folder-grip])')) return;
            const bounds = event.currentTarget.getBoundingClientRect();
            gesture.current = {
              id: folder.id, pointer: event.pointerId, x: event.clientX, y: event.clientY,
              startX: event.clientX, startY: event.clientY,
              offsetX: event.clientX - bounds.left, offsetY: event.clientY - bounds.top,
              active: false, frame: 0, excluded: folderSubtree(folder.id, byId),
            };
          }}
          className={`group relative flex items-center gap-1.5 h-[28px] px-2 hover:bg-ui-elevated transition-colors ${
            isDragging ? 'opacity-40' : ''
          } ${position === 'inside' ? 'bg-ui-elevated outline outline-1 -outline-offset-1 outline-ui-accent' : ''}`}
          style={{ paddingLeft: 8 + Math.min(depth, 9) * 12 }}
        >
          {(position === 'before' || position === 'after') && (
            <span aria-hidden="true" className={`pointer-events-none absolute right-2 h-0.5 bg-ui-accent ${position === 'before' ? 'top-0' : 'bottom-0'}`}
              style={{ left: 8 + Math.min(depth, 9) * 12 }} />
          )}
          <button type="button" onClick={() => toggleFolder(folder.id)}
            aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${folder.name}`}
            aria-expanded={!isCollapsed} className="shrink-0 text-ui-muted hover:text-ui-ink">
            {isCollapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
          <button type="button" data-folder-grip={canDrag || undefined}
            onClick={() => isOnline ? toggleFolder(folder.id) : onOpenFolder(folder.id)}
            title={isOnline ? `Shared online${folder.sharedBy ? ` by ${folder.sharedBy}` : ''}` : `Edit variables for ${folder.name}`}
            className={`flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12px] font-medium text-ui-ink ${canDrag ? 'touch-none select-none cursor-grab active:cursor-grabbing' : ''}`}>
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
            title={
              lockedFolderIds.has(folder.id)
                ? 'Shared via Google Drive (Online Sharing) — disconnect pairing to disable'
                : folder.lanShared
                  ? (lanSharing
                    ? 'Shared on LAN & ready for Google Drive · Click to disable'
                    : 'Sharing enabled for Google Drive & LAN · Click to disable')
                  : 'Enable sharing for Google Drive & LAN'
            }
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
            {onRenameFolder && <button
              type="button"
              title={folder.desktopParent ? 'Rename folder' : 'Rename collection'}
              aria-label={`Rename ${folder.name}`}
              onClick={() => {
                setFolderTarget(undefined);
                setRenameTarget({ id: folder.id, name: folder.name });
              }}
              className="p-0.5 rounded-[3px] text-ui-secondary hover:text-ui-ink hover:bg-ui-border cursor-pointer"
            >
              <Pencil className="w-3 h-3" />
            </button>}
            {onDuplicateFolder && <button
              type="button"
              title={folder.desktopParent ? 'Duplicate folder' : 'Duplicate collection'}
              aria-label={`Duplicate ${folder.name}`}
              onClick={() => onDuplicateFolder(folder.id)}
              className="p-0.5 rounded-[3px] text-ui-secondary hover:text-ui-ink hover:bg-ui-border cursor-pointer"
            >
              <Copy className="w-3 h-3" />
            </button>}

            <button
              type="button"
              onClick={() => onDeleteFolder(folder.id)}
              title="Delete folder and its contents"
              className="p-0.5 rounded-[3px] text-ui-secondary hover:text-ui-danger hover:bg-ui-border cursor-pointer"
            >
              <Trash2 className="w-3 h-3" />
            </button>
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
                const isEditingReq = !isOnline && Boolean(onRenameRequest) && editingRequest?.id === req.id;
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
                    {isEditingReq && editingRequest ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (onRenameRequest && onRenameRequest(req.id, editingRequest.name)) {
                            setEditingRequest(null);
                          }
                        }}
                        onClick={(e) => e.stopPropagation()}
                        className="flex min-w-0 flex-1 items-center gap-1"
                      >
                        {Object.hasOwn(METHOD_STYLES, method) ? <MethodBadge method={method} compact />
                          : <span className="font-mono text-[10px]">{req.method}</span>}
                        <input
                          type="text"
                          autoFocus
                          value={editingRequest.name}
                          onFocus={(e) => e.currentTarget.select()}
                          onChange={(e) => setEditingRequest({ id: req.id, name: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.stopPropagation();
                              setEditingRequest(null);
                            }
                          }}
                          aria-label="Rename request"
                          className="min-w-0 flex-1 h-[22px] px-1.5 bg-ui-canvas border border-ui-accent rounded-[3px] text-[12px] text-ui-ink focus:outline-none"
                        />
                        <button
                          type="submit"
                          title="Save rename"
                          aria-label="Save rename"
                          className="p-0.5 rounded-[3px] text-ui-green hover:bg-ui-border cursor-pointer shrink-0"
                        >
                          <Check className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          title="Cancel rename"
                          aria-label="Cancel rename"
                          onClick={() => setEditingRequest(null)}
                          className="p-0.5 rounded-[3px] text-ui-secondary hover:text-ui-danger hover:bg-ui-border cursor-pointer shrink-0"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </form>
                    ) : (
                      <>
                        <button type="button" title={isOnline ? 'Open shared request' : 'Double-click to rename'}
                          className="flex min-w-0 flex-1 items-center gap-2 self-stretch text-left"
                          onClick={() => {
                            if (isOnline) onOpenOnlineRequest(req.id);
                            else onSelectRequest(req.id);
                            if (isOverlay && onCloseOverlay) onCloseOverlay();
                          }}
                          onDoubleClick={(e) => {
                            if (!isOnline && onRenameRequest) {
                              e.stopPropagation();
                              setEditingRequest({ id: req.id, name: req.name });
                            }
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
                      </>
                    )}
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

        {renameTarget && onRenameFolder && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (onRenameFolder(renameTarget.id, renameTarget.name)) {
                setRenameTarget(undefined);
              }
            }}
            className="mt-2"
          >
            <label htmlFor={isOverlay ? 'overlay-rename-folder' : 'rename-folder'} className="block truncate text-[11px] text-ui-secondary">
              {byId.get(renameTarget.id)?.desktopParent ? 'Rename folder' : 'Rename collection'}
            </label>
            <div className="mt-1 flex items-center gap-1">
              <input
                type="text"
                id={isOverlay ? 'overlay-rename-folder' : 'rename-folder'}
                autoFocus
                value={renameTarget.name}
                onChange={(e) => setRenameTarget({ ...renameTarget, name: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setRenameTarget(undefined);
                }}
                placeholder="New name..."
                className="min-w-0 flex-1 h-[26px] px-2 bg-ui-canvas border border-ui-accent rounded-[4px] text-[12px] text-ui-ink placeholder-ui-muted focus:outline-none"
              />
              <button
                type="submit"
                className="h-[26px] px-2 bg-ui-accent text-white text-[11px] font-semibold rounded-[4px] hover:bg-ui-accent-hover cursor-pointer"
              >
                Save
              </button>
              <button
                type="button"
                aria-label="Cancel rename"
                onClick={() => setRenameTarget(undefined)}
                className="p-1 text-ui-secondary hover:text-ui-ink cursor-pointer"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Collection Tree */}
      <div ref={tree} className="flex-1 overflow-y-auto py-1.5"
        onPointerDownCapture={() => { suppressClick.current = false; }}
        onPointerMove={movePointer}
        onPointerUp={dropPointer}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={event => {
          if (event.target === event.currentTarget) cancelDrag();
        }}
        onClickCapture={event => {
          if (!suppressClick.current || event.detail === 0) return;
          suppressClick.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}>
        {treeFolders.filter(folder => !folder.desktopParent || !byId.has(folder.desktopParent)).map(folder => renderFolder(folder, 0))}
        {draggingFolderId && <>
          <div data-root-drop className={`sticky bottom-0 mx-2 rounded border border-dashed bg-ui-surface px-3 py-2 text-xs ${dropTarget?.id === null ? 'border-ui-accent text-ui-accent' : 'border-ui-border text-ui-secondary'}`}>
            Move to top level
          </div>
          {createPortal(
            <div ref={preview} aria-hidden="true" style={{ width: Math.max(120, width - 12), visibility: 'hidden' }}
              className="pointer-events-none fixed left-0 top-0 z-[100] flex h-7 items-center gap-2 rounded border border-ui-accent bg-ui-elevated px-2 text-xs font-medium text-ui-ink shadow-xl will-change-transform">
              <Folder className="h-3.5 w-3.5 shrink-0 text-ui-accent" />
              <span className="truncate">{byId.get(draggingFolderId)?.name}</span>
            </div>, document.body)}
        </>}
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
