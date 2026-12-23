import { invoke, isTauri } from '@tauri-apps/api/core';
import { type OperationResult } from './OperationResultDialog';
import { executeDesktop } from '../main';
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import {
  Ban,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Clock,
  Columns2,
  Copy,
  Download,
  ExternalLink,
  FileSpreadsheet,
  Folder,
  FolderPlus,
  History,
  ImagePlus,
  Link2,
  Loader2,
  Paperclip,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
  XCircle,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  ApiEnvironment,
  ApiRequest,
  AssertionResult,
  CollectionFolder,
  TestCase,
  TestEvidenceImage,
  TestRun,
  TestRunResultItem,
  TestScenario,
  TestScenarioAttachment,
  TestStatus,
} from '../types/api';
import {
  environmentForRequest,
  evaluateAssertions,
  formatBytes,
  resolveRequestPayload,
  uid,
} from '../utils/httpUtils';
import { DEFAULT_POST_REQUEST_SCRIPT, DEFAULT_PRE_REQUEST_SCRIPT, runRequestScript } from '../utils/requestScript';
import { folderAncestors } from '../utils/folderTree';
import { buildQaReportHtml, buildQaReportMarkdown } from '../utils/qaReport';
import {
  applyScenarioToRequest,
  computeTestRunSummary,
  exportScenariosQaCsv,
  exportTestRunCsv,
  mergeScenarioEnvironment,
  normalizeEvidenceStage,
  parseScenariosFromText,
  upsertScenarioEvidenceImage,
  upsertScenarioEvidenceImages,
} from '../utils/testScenarios';
import { extractClipboardImages, isVideoAttachment, isVideoEvidence, playableVideoDataUrl, prepareEvidenceMedia } from '../utils/imageEvidence';
import { getStatusColorClasses, MethodBadge } from './MethodBadge';

type RunnerSubTab = 'execute' | 'cases' | 'runs';

const STATUS_BADGE: Record<TestStatus, { label: string; cls: string }> = {
  passed: { label: 'Passed', cls: 'bg-ui-green/15 text-ui-green border-ui-green/35' },
  failed: { label: 'Failed', cls: 'bg-ui-danger/15 text-ui-danger border-ui-danger/35' },
  blocked: { label: 'Blocked', cls: 'bg-ui-amber/15 text-ui-amber border-ui-amber/35' },
  retest: { label: 'Retest', cls: 'bg-ui-sky/15 text-ui-sky border-ui-sky/35' },
  untested: { label: 'Untested', cls: 'bg-ui-elevated text-ui-muted border-ui-border' },
};

const PRIORITY_BADGE: Record<TestCase['priority'], string> = {
  critical: 'text-ui-danger border-ui-danger/40 bg-ui-danger/10',
  high: 'text-ui-amber border-ui-amber/40 bg-ui-amber/10',
  medium: 'text-ui-sky border-ui-sky/40 bg-ui-sky/10',
  low: 'text-ui-muted border-ui-border bg-ui-elevated',
};

interface TestRailViewProps {
  folders: CollectionFolder[];
  requests: ApiRequest[];
  activeEnv: ApiEnvironment | undefined;
  scenarios: TestScenario[];
  onChangeScenarios: (next: TestScenario[] | ((prev: TestScenario[]) => TestScenario[])) => void;
  testCases: TestCase[];
  onChangeTestCases: (next: TestCase[] | ((prev: TestCase[]) => TestCase[])) => void;
  testRuns: TestRun[];
  onAddTestRun: (run: TestRun) => void;
  onUpdateTestRun: (run: TestRun) => void;
  onDeleteTestRun: (runId: string) => void;
  reportResult: (result: OperationResult) => void;
  onOpenRequest: (requestId: string) => void;
}

const MIN_PREVIEW_ZOOM = 0.5;
const MAX_PREVIEW_ZOOM = 4;
const PREVIEW_ZOOM_STEP = 0.25;

function clampPreviewZoom(value: number): number {
  return Math.min(MAX_PREVIEW_ZOOM, Math.max(MIN_PREVIEW_ZOOM, Number(value.toFixed(2))));
}

function ZoomableImagePane({
  src,
  alt,
  borderClass,
  maxHeightClass = 'max-h-[68dvh]',
  maxWidthClass,
  label,
  labelClass,
  caption,
}: {
  src: string;
  alt: string;
  borderClass: string;
  maxHeightClass?: string;
  maxWidthClass?: string;
  label?: string;
  labelClass?: string;
  caption?: string;
}) {
  const [view, setView] = useState({ zoom: 1, panX: 0, panY: 0 });
  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const zoomPercent = Math.round(view.zoom * 100);
  const setZoomLevel = (next: number) => {
    const clamped = clampPreviewZoom(next);
    setView((prev) =>
      clamped <= 1 ? { zoom: clamped, panX: 0, panY: 0 } : { ...prev, zoom: clamped },
    );
  };
  const resetView = () => setView({ zoom: 1, panX: 0, panY: 0 });

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    e.stopPropagation();
    const delta = e.deltaY < 0 ? PREVIEW_ZOOM_STEP : -PREVIEW_ZOOM_STEP;
    setView((prev) => {
      const clamped = clampPreviewZoom(prev.zoom + delta);
      return clamped <= 1 ? { zoom: clamped, panX: 0, panY: 0 } : { ...prev, zoom: clamped };
    });
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (view.zoom <= 1 || e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      originX: view.panX,
      originY: view.panY,
    };
    setDragging(true);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    setView((prev) => ({
      ...prev,
      panX: dragRef.current ? dragRef.current.originX + dx : prev.panX,
      panY: dragRef.current ? dragRef.current.originY + dy : prev.panY,
    }));
  };

  const handlePointerEnd = () => {
    dragRef.current = null;
    setDragging(false);
  };

  const handleDoubleClick = () => {
    if (view.zoom !== 1) resetView();
    else setView({ zoom: 2, panX: 0, panY: 0 });
  };

  return (
    <div className="space-y-1.5 min-w-0">
      <div className="flex items-center justify-between gap-2 min-w-0">
        {label ? (
          <div className={`text-[11px] font-semibold uppercase truncate ${labelClass ?? 'text-ui-secondary'}`}>
            {label}
          </div>
        ) : (
          <span className="text-[10.5px] text-ui-muted truncate">
            {view.zoom > 1 ? 'Drag to pan · Double-click to reset' : 'Ctrl+Scroll or double-click to zoom'}
          </span>
        )}
        <div className="inline-flex items-center rounded border border-ui-border bg-ui-elevated overflow-hidden shrink-0">
          <button
            type="button"
            disabled={view.zoom <= MIN_PREVIEW_ZOOM}
            onClick={() => setZoomLevel(view.zoom - PREVIEW_ZOOM_STEP)}
            title="Zoom out"
            aria-label={`Zoom out ${alt}`}
            className="inline-flex items-center justify-center px-1.5 py-0.5 hover:bg-ui-hover disabled:opacity-40 disabled:cursor-not-allowed text-ui-ink cursor-pointer"
          >
            <ZoomOut className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={resetView}
            title="Reset zoom to 100%"
            aria-label={`Reset zoom ${alt}`}
            className="px-1.5 py-0.5 text-[10.5px] font-mono tabular-nums text-ui-secondary hover:text-ui-ink hover:bg-ui-hover border-x border-ui-border cursor-pointer min-w-[42px]"
          >
            {zoomPercent}%
          </button>
          <button
            type="button"
            disabled={view.zoom >= MAX_PREVIEW_ZOOM}
            onClick={() => setZoomLevel(view.zoom + PREVIEW_ZOOM_STEP)}
            title="Zoom in"
            aria-label={`Zoom in ${alt}`}
            className="inline-flex items-center justify-center px-1.5 py-0.5 hover:bg-ui-hover disabled:opacity-40 disabled:cursor-not-allowed text-ui-ink cursor-pointer"
          >
            <ZoomIn className="w-3 h-3" />
          </button>
        </div>
      </div>
      <div
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onDoubleClick={handleDoubleClick}
        className={`${maxHeightClass} ${maxWidthClass ?? 'w-full'} overflow-hidden rounded border ${borderClass} bg-black/25 flex items-center justify-center select-none ${
          view.zoom > 1 ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-zoom-in'
        }`}
      >
        <img
          src={src}
          alt={alt}
          draggable={false}
          style={{
            transform: `translate(${view.panX}px, ${view.panY}px) scale(${view.zoom})`,
            transformOrigin: 'center center',
            transition: dragging ? 'none' : 'transform 120ms ease-out',
          }}
          className={`${maxHeightClass} ${maxWidthClass ?? 'w-full'} object-contain pointer-events-none`}
        />
      </div>
      {caption && (
        <p className="text-[11.5px] text-ui-secondary bg-ui-canvas px-2.5 py-1.5 rounded border border-ui-border">
          {caption}
        </p>
      )}
    </div>
  );
}

export function TestRailView({
  folders,
  requests,
  activeEnv,
  scenarios,
  onChangeScenarios,
  testCases,
  onChangeTestCases,
  testRuns,
  onAddTestRun,
  onUpdateTestRun,
  onDeleteTestRun,
  reportResult,
  onOpenRequest,
}: TestRailViewProps) {
  const [subTab, setSubTab] = useState<RunnerSubTab>('cases');
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('postdove.testrail.sidebarWidth'));
      if (Number.isFinite(saved) && saved >= 220 && saved <= 520) return saved;
    } catch {
      // ignore storage errors
    }
    return 290;
  });
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const [sectionSearch, setSectionSearch] = useState('');
  const [sectionFilter, setSectionFilter] = useState<'with-scenarios' | 'with-images' | 'all'>('with-scenarios');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [pinnedFolderIds, setPinnedFolderIds] = useState<Set<string>>(() => new Set());
  const [addSectionOpen, setAddSectionOpen] = useState(false);
  const [addSectionQuery, setAddSectionQuery] = useState('');

  const [selectedFolderId, setSelectedFolderId] = useState<string>(() => {
    const folderIdsWithScn = new Set(scenarios.map((s) => s.folderId));
    const folderIdsWithCase = new Set(testCases.map((tc) => tc.sectionId));
    const firstActive = folders.find((f) => folderIdsWithScn.has(f.id) || folderIdsWithCase.has(f.id));
    return firstActive?.id || folders[0]?.id || '';
  });
  const [runName, setRunName] = useState('');
  const [delayMs, setDelayMs] = useState<number>(100);
  const [blockOnFail, setBlockOnFail] = useState<boolean>(false);
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<TestRunResultItem[]>([]);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [progressText, setProgressText] = useState<string>('');
  const [selectedScenarioIds, setSelectedScenarioIds] = useState<Set<string> | null>(null);

  // Scenarios & Cases tab state
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [newCaseTitle, setNewCaseTitle] = useState('');
  const [newCasePriority, setNewCasePriority] = useState<TestCase['priority']>('medium');
  const [newCaseRequestId, setNewCaseRequestId] = useState('');
  const [newCaseExpected, setNewCaseExpected] = useState('');
  const [editingCaseId, setEditingCaseId] = useState<string | null>(null);
  const [editCaseDraft, setEditCaseDraft] = useState<{
    title: string;
    priority: TestCase['priority'];
    requestId: string;
    preconditions: string;
    expectedResult: string;
  }>({ title: '', priority: 'medium', requestId: '', preconditions: '', expectedResult: '' });

  // Test Runs tab state
  const [activeRunId, setActiveRunId] = useState<string>(testRuns[0]?.id || '');
  const [executedRunId, setExecutedRunId] = useState<string>('');
  const [runStatusFilter, setRunStatusFilter] = useState<'all' | TestStatus>('all');
  const [runRoleFilter, setRunRoleFilter] = useState<string>('all');
  const [previewImage, setPreviewImage] = useState<TestEvidenceImage | null>(null);
  const [previewPair, setPreviewPair] = useState<{ before?: TestEvidenceImage; after?: TestEvidenceImage } | null>(null);
  const [compareMode, setCompareMode] = useState<'side-by-side' | 'slider'>('side-by-side');
  const [sliderPos, setSliderPos] = useState(50);
  const [driveShareBusy, setDriveShareBusy] = useState(false);
  const [copiedDriveLink, setCopiedDriveLink] = useState(false);
  const [driveLinksById, setDriveLinksById] = useState<Record<string, string>>({});
  const [hydratedDataById, setHydratedDataById] = useState<Record<string, string>>({});
  const [hydratingPreview, setHydratingPreview] = useState(false);
  const previewDialog = useRef<HTMLDialogElement>(null);

  const resolveMediaDataUrl = async (
    media: { id: string; name: string; dataUrl?: string; driveFileId?: string; mediaType?: 'image' | 'video' },
    mimeHint?: string,
  ): Promise<string> => {
    if (media.dataUrl) return media.dataUrl;
    if (hydratedDataById[media.id]) return hydratedDataById[media.id];
    if (!media.driveFileId || !isTauri()) return '';
    const fetched = await invoke<string>('drive_read_media', {
      fileIdArg: media.driveFileId,
      mimeType: mimeHint ?? null,
    });
    const normalized = isVideoEvidence({
      dataUrl: fetched,
      mediaType: media.mediaType,
      name: media.name,
    })
      ? playableVideoDataUrl(fetched, media.name, mimeHint)
      : fetched;
    setHydratedDataById((prev) => ({ ...prev, [media.id]: normalized }));
    return normalized;
  };

  const ensureMediaDriveLink = async (media: TestEvidenceImage): Promise<string> => {
    const cached = media.driveUrl || driveLinksById[media.id];
    if (cached) return cached;
    if (!isTauri()) {
      throw new Error('Google Drive upload is only available in PostDove Desktop.');
    }
    const res = await invoke<{ fileId: string; link: string }>('drive_share_media', {
      name: media.name,
      dataUrl: media.dataUrl || hydratedDataById[media.id] || '',
      existingFileId: media.driveFileId ?? null,
    });
    const link = res.link;
    setDriveLinksById((prev) => ({ ...prev, [media.id]: link }));
    setPreviewImage((prev) => (prev && prev.id === media.id ? { ...prev, driveUrl: link } : prev));
    setPreviewPair((prev) =>
      prev
        ? {
            before: prev.before?.id === media.id ? { ...prev.before, driveUrl: link } : prev.before,
            after: prev.after?.id === media.id ? { ...prev.after, driveUrl: link } : prev.after,
          }
        : prev
    );
    onChangeScenarios((prev) =>
      prev.map((scn) => ({
        ...scn,
        ...(scn.evidenceImages?.some((img) => img.id === media.id)
          ? {
              evidenceImages: scn.evidenceImages.map((img) =>
                img.id === media.id ? { ...img, driveUrl: link } : img
              ),
            }
          : {}),
        ...(scn.attachments?.some((att) => att.id === media.id)
          ? {
              attachments: scn.attachments.map((att) =>
                att.id === media.id ? { ...att, driveUrl: link } : att
              ),
            }
          : {}),
      }))
    );
    return link;
  };

  const handleCopyDriveLink = async () => {
    if (!previewImage || driveShareBusy) return;
    setDriveShareBusy(true);
    try {
      let textToCopy = '';
      if (previewPair?.before && previewPair?.after) {
        const beforeLink = await ensureMediaDriveLink(previewPair.before);
        const afterLink = await ensureMediaDriveLink(previewPair.after);
        textToCopy = `Before: ${beforeLink}\nAfter: ${afterLink}`;
      } else {
        textToCopy = await ensureMediaDriveLink(previewImage);
      }
      await navigator.clipboard.writeText(textToCopy);
      setCopiedDriveLink(true);
      window.setTimeout(() => setCopiedDriveLink(false), 2000);
    } catch (err) {
      reportResult({
        action: 'Copy Google Drive Link',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setDriveShareBusy(false);
    }
  };

  const folderById = useMemo(() => new Map(folders.map((folder) => [folder.id, folder])), [folders]);
  const rootFolderId = useMemo(() => {
    if (!selectedFolderId) return '';
    return folderAncestors(selectedFolderId, folderById)[0]?.id ?? selectedFolderId;
  }, [selectedFolderId, folderById]);

  useEffect(() => {
    try {
      window.localStorage.setItem('postdove.testrail.sidebarWidth', String(sidebarWidth));
    } catch {
      // ignore
    }
  }, [sidebarWidth]);

  const startSidebarResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    setIsResizingSidebar(true);
    const onMove = (ev: PointerEvent) => {
      const next = Math.min(520, Math.max(220, startWidth + (ev.clientX - startX)));
      setSidebarWidth(next);
    };
    const onUp = () => {
      setIsResizingSidebar(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const requestsByFolder = useMemo(() => {
    const grouped = new Map<string, ApiRequest[]>();
    for (const request of requests) {
      const ids = [request.folderId, ...folderAncestors(request.folderId, folderById).map((folder) => folder.id)];
      for (const id of ids) {
        const group = grouped.get(id) ?? [];
        group.push(request);
        grouped.set(id, group);
      }
    }
    return grouped;
  }, [folderById, requests]);

  const allRoles = useMemo(() => {
    const set = new Set<string>();
    for (const s of scenarios) {
      const r = s.role?.trim();
      if (r) set.add(r);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [scenarios]);

  const scenariosForFolder = (folderId: string) => {
    const rootId = folderAncestors(folderId, folderById)[0]?.id ?? folderId;
    return scenarios.filter((s) => s.folderId === folderId || s.folderId === rootId || s.folderId === 'global');
  };

  const directScenariosForFolder = (folderId: string) =>
    scenarios.filter((s) => s.folderId === folderId);

  const directCasesForFolder = (folderId: string) =>
    testCases.filter((tc) => tc.sectionId === folderId);

  const visibleFolders = useMemo(() => {
    const q = sectionSearch.trim().toLowerCase();
    return folders.filter((f) => {
      const directScns = directScenariosForFolder(f.id);
      const directCases = directCasesForFolder(f.id);
      const hasAnyContent = directScns.length > 0 || directCases.length > 0 || pinnedFolderIds.has(f.id);
      const hasImages = directScns.some((s) => (s.evidenceImages?.length ?? 0) > 0);

      if (sectionFilter === 'with-scenarios' && !hasAnyContent) return false;
      if (sectionFilter === 'with-images' && !hasImages && !pinnedFolderIds.has(f.id)) return false;

      if (roleFilter !== 'all') {
        const matchesRole = directScns.some((s) => (s.role?.trim() ?? '') === roleFilter);
        if (!matchesRole) return false;
      }

      if (q) {
        const path = [...folderAncestors(f.id, folderById), f].map((x) => x.name).join(' / ').toLowerCase();
        const matchesPath = path.includes(q);
        const matchesScn = directScns.some(
          (s) =>
            s.name.toLowerCase().includes(q) ||
            (s.role ?? '').toLowerCase().includes(q) ||
            (s.category ?? '').toLowerCase().includes(q) ||
            (s.testId ?? '').toLowerCase().includes(q) ||
            Object.entries(s.variables).some(([k, v]) => k.toLowerCase().includes(q) || v.toLowerCase().includes(q))
        );
        const matchesCase = directCases.some((tc) => tc.title.toLowerCase().includes(q));
        if (!matchesPath && !matchesScn && !matchesCase) return false;
      }

      return true;
    });
  }, [folders, scenarios, testCases, pinnedFolderIds, sectionFilter, roleFilter, sectionSearch, folderById]);

  const addableFolders = useMemo(() => {
    const shown = new Set(visibleFolders.map((f) => f.id));
    const q = addSectionQuery.trim().toLowerCase();
    return folders.filter((f) => {
      if (shown.has(f.id)) return false;
      if (!q) return true;
      const path = [...folderAncestors(f.id, folderById), f].map((x) => x.name).join(' / ').toLowerCase();
      return path.includes(q);
    });
  }, [folders, visibleFolders, addSectionQuery, folderById]);

  const targetRequests = requestsByFolder.get(selectedFolderId) ?? [];

  const folderScenarios = useMemo(
    () => (selectedFolderId ? scenariosForFolder(selectedFolderId) : []),
    [scenarios, rootFolderId, selectedFolderId, folderById]
  );

  const filteredFolderScenarios = useMemo(() => {
    const q = sectionSearch.trim().toLowerCase();
    return folderScenarios.filter((s) => {
      if (roleFilter !== 'all' && (s.role?.trim() ?? '') !== roleFilter) return false;
      if (sectionFilter === 'with-images' && (s.evidenceImages?.length ?? 0) === 0) return false;
      if (q) {
        const path = selectedFolderId
          ? [...folderAncestors(selectedFolderId, folderById), folderById.get(selectedFolderId)]
              .filter(Boolean)
              .map((x) => x!.name)
              .join(' / ')
              .toLowerCase()
          : '';
        // If the search matched the folder path itself, keep all scenarios in that folder visible.
        if (path.includes(q)) return true;
        return (
          s.name.toLowerCase().includes(q) ||
          (s.role ?? '').toLowerCase().includes(q) ||
          (s.category ?? '').toLowerCase().includes(q) ||
          (s.testId ?? '').toLowerCase().includes(q) ||
          Object.entries(s.variables).some(([k, v]) => k.toLowerCase().includes(q) || v.toLowerCase().includes(q))
        );
      }
      return true;
    });
  }, [folderScenarios, roleFilter, sectionFilter, sectionSearch, selectedFolderId, folderById]);

  const effectiveSelectedScenarioIds = useMemo(() => {
    if (selectedScenarioIds !== null) return selectedScenarioIds;
    return new Set(folderScenarios.filter((s) => s.enabled).map((s) => s.id));
  }, [selectedScenarioIds, folderScenarios]);

  const scenariosToRun = useMemo(
    () => folderScenarios.filter((s) => effectiveSelectedScenarioIds.has(s.id)),
    [folderScenarios, effectiveSelectedScenarioIds]
  );

  const folderCases = useMemo(() => {
    const reqIds = new Set(targetRequests.map((r) => r.id));
    return testCases.filter(
      (tc) => tc.sectionId === selectedFolderId || tc.sectionId === rootFolderId || (tc.requestId && reqIds.has(tc.requestId))
    );
  }, [testCases, selectedFolderId, rootFolderId, targetRequests]);

  const summary = useMemo(() => computeTestRunSummary(results), [results]);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleScenarioSelected = (id: string) => {
    setSelectedScenarioIds((prev) => {
      const base = prev ? new Set(prev) : new Set(folderScenarios.filter((s) => s.enabled).map((s) => s.id));
      if (base.has(id)) base.delete(id);
      else base.add(id);
      return base;
    });
  };

  const handleRunCollection = async () => {
    if (running || targetRequests.length === 0) return;
    const scenarioBatch: Array<TestScenario | undefined> = scenariosToRun.length > 0 ? scenariosToRun : [undefined];
    const totalSteps = scenarioBatch.length * targetRequests.length;

    setRunning(true);
    setResults([]);
    setProgressText(`0/${totalSteps}`);
    setExpandedIds(new Set());

    const collected: TestRunResultItem[] = [];
    let stepIndex = 0;

    for (const scenario of scenarioBatch) {
      // Isolate environment & collection variables per scenario so tokens/roles never bleed across scenarios.
      let runnerEnv = mergeScenarioEnvironment(activeEnv, scenario);
      const runnerCollectionVars = new Map<string, ApiEnvironment['variables']>();
      let scenarioBlocked = false;

      for (let i = 0; i < targetRequests.length; i++) {
        stepIndex += 1;
        setProgressText(`${stepIndex}/${totalSteps}`);
        const baseReq = targetRequests[i];
        const linkedCase = folderCases.find((tc) => tc.requestId === baseReq.id);

        if (scenarioBlocked) {
          collected.push({
            id: uid('res'),
            testCaseId: linkedCase?.id,
            requestId: baseReq.id,
            requestName: baseReq.name,
            method: baseReq.method,
            resolvedUrl: baseReq.url,
            scenarioId: scenario?.id,
            scenarioName: scenario?.name,
            role: scenario?.role,
            status: 'blocked',
            httpStatus: null,
            statusText: 'Blocked',
            durationMs: 0,
            sizeBytes: 0,
            passedCount: 0,
            failedCount: 0,
            assertionResults: [],
            comment: 'Blocked because a previous step in this scenario failed.',
          });
          setResults([...collected]);
          continue;
        }

        let req = applyScenarioToRequest(baseReq, scenario);
        const reqRootFolder = folderAncestors(req.folderId, folderById)[0]?.id ?? req.folderId;
        if (req.collectionProfile && runnerCollectionVars.has(reqRootFolder)) {
          const prevVars = runnerCollectionVars.get(reqRootFolder) ?? [];
          req = applyScenarioToRequest({ ...req, desktopVariables: prevVars }, scenario);
        }

        try {
          const mergeChanges = (changes: Map<string, string>) => {
            if (!changes.size) return;
            if (req.collectionProfile) {
              const vars = [...(req.desktopVariables ?? [])];
              for (const [key, value] of changes) {
                if (!key.trim()) continue;
                const idx = vars.findIndex((v) => v.key === key && v.enabled);
                if (idx >= 0) vars[idx] = { ...vars[idx], currentValue: value };
                else vars.push({ id: uid('var'), key, initialValue: '', currentValue: value, enabled: true, isSecret: false });
              }
              req = { ...req, desktopVariables: vars };
              runnerCollectionVars.set(reqRootFolder, vars);
            } else if (runnerEnv) {
              const vars = [...runnerEnv.variables];
              for (const [key, value] of changes) {
                if (!key.trim()) continue;
                const idx = vars.findIndex((v) => v.key === key && v.enabled);
                if (idx >= 0) vars[idx] = { ...vars[idx], currentValue: value };
                else vars.push({ id: uid('var'), key, initialValue: '', currentValue: value, enabled: true, isSecret: false });
              }
              runnerEnv = { ...runnerEnv, variables: vars };
            }
          };

          const preScript = req.preRequestScript === undefined ? DEFAULT_PRE_REQUEST_SCRIPT : req.preRequestScript;
          const preRes = await runRequestScript(preScript, environmentForRequest(req, runnerEnv), undefined, {
            hasScope: Boolean(req.collectionProfile || runnerEnv),
            onHttpRequest: async (httpReq) => {
              const res = await executeDesktop(httpReq);
              return { status: res.data.status, statusText: res.data.statusText, headers: res.data.headers, body: res.data.body, error: res.data.error };
            },
          });
          mergeChanges(preRes.changes);

          const resolved = resolveRequestPayload(req, runnerEnv);
          const { ok, data } = await executeDesktop(resolved);
          if (ok && !data.error) {
            const postScript = req.postRequestScript === undefined ? DEFAULT_POST_REQUEST_SCRIPT : req.postRequestScript;
            // A broken post-request script must not replace the real HTTP result.
            try {
              const postRes = await runRequestScript(
                postScript,
                environmentForRequest(req, runnerEnv),
                { body: data.body ?? '', status: data.status, headers: data.headers ?? {} },
                { hasScope: Boolean(req.collectionProfile || runnerEnv) }
              );
              mergeChanges(postRes.changes);
            } catch (scriptError) {
              console.warn(`Post-request script failed for ${req.name}:`, scriptError);
            }
          }

          if (!ok || data.error) {
            collected.push({
              id: uid('res'),
              testCaseId: linkedCase?.id,
              requestId: req.id,
              requestName: req.name,
              method: req.method,
              resolvedUrl: resolved.url,
              scenarioId: scenario?.id,
              scenarioName: scenario?.name,
              role: scenario?.role,
              status: 'failed',
              httpStatus: null,
              statusText: 'Error',
              durationMs: data.durationMs || 0,
              sizeBytes: 0,
              passedCount: 0,
              failedCount: Math.max(1, req.assertions.filter((a) => a.enabled).length),
              assertionResults: [],
              error: data.error || 'Network or proxy failure',
            });
            if (blockOnFail) scenarioBlocked = true;
          } else {
            const assertionResults: AssertionResult[] = evaluateAssertions(
              req.assertions,
              data.status,
              data.durationMs,
              data.headers || {},
              data.body || ''
            );

            if (scenario?.expectedStatus && scenario.expectedStatus > 0) {
              assertionResults.push({
                ruleId: `scn_status_${scenario.id}`,
                label: `Scenario "${scenario.name}" status == ${scenario.expectedStatus}`,
                passed: data.status === scenario.expectedStatus,
                actual: String(data.status),
                expected: String(scenario.expectedStatus),
              });
            }

            const passedCount = assertionResults.filter((a) => a.passed).length;
            const failedCount = assertionResults.length - passedCount;
            const status: TestStatus = failedCount > 0 ? 'failed' : 'passed';

            collected.push({
              id: uid('res'),
              testCaseId: linkedCase?.id,
              requestId: req.id,
              requestName: req.name,
              method: req.method,
              resolvedUrl: resolved.url,
              scenarioId: scenario?.id,
              scenarioName: scenario?.name,
              role: scenario?.role,
              status,
              httpStatus: data.status,
              statusText: data.statusText,
              durationMs: data.durationMs,
              sizeBytes: data.sizeBytes,
              passedCount,
              failedCount,
              assertionResults,
            });

            if (status === 'failed' && blockOnFail) {
              scenarioBlocked = true;
            }
          }
        } catch (err) {
          collected.push({
            id: uid('res'),
            testCaseId: linkedCase?.id,
            requestId: req.id,
            requestName: req.name,
            method: req.method,
            resolvedUrl: req.url,
            scenarioId: scenario?.id,
            scenarioName: scenario?.name,
            role: scenario?.role,
            status: 'failed',
            httpStatus: null,
            statusText: 'Error',
            durationMs: 0,
            sizeBytes: 0,
            passedCount: 0,
            failedCount: Math.max(1, req.assertions.filter((a) => a.enabled).length),
            assertionResults: [],
            error: err instanceof Error ? err.message : String(err),
          });
          if (blockOnFail) scenarioBlocked = true;
        }

        setResults([...collected]);

        if (delayMs > 0 && stepIndex < totalSteps) {
          await new Promise((res) => setTimeout(res, delayMs));
        }
      }
    }

    const folderTitle = folderById.get(selectedFolderId)?.name || 'Collection';
    const savedRun: TestRun = {
      id: uid('run'),
      name: runName.trim() || `${folderTitle} · ${new Date().toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit' })}`,
      folderId: selectedFolderId,
      createdAt: new Date().toISOString(),
      environmentName: activeEnv?.name || 'None',
      results: collected,
    };
    onAddTestRun(savedRun);
    setExecutedRunId(savedRun.id);
    setActiveRunId(savedRun.id);
    setRunning(false);
    setProgressText('');
  };

  const openImagePreview = (img: TestEvidenceImage, groupImages?: TestEvidenceImage[]) => {
    const hydrateSync = (item: TestEvidenceImage): TestEvidenceImage =>
      item.dataUrl || !hydratedDataById[item.id] ? item : { ...item, dataUrl: hydratedDataById[item.id] };

    const initialImg = hydrateSync(img);
    const before = groupImages?.find((i) => normalizeEvidenceStage(i.stage) === 'before');
    const after = groupImages?.find((i) => normalizeEvidenceStage(i.stage) === 'after');
    const initialPair = before && after ? { before: hydrateSync(before), after: hydrateSync(after) } : null;

    setPreviewPair(initialPair);
    setPreviewImage(initialImg);
    setCompareMode('side-by-side');
    setSliderPos(50);
    previewDialog.current?.showModal();

    const targets = [initialImg, ...(initialPair ? [initialPair.before, initialPair.after] : [])].filter(
      (t) => !t.dataUrl && Boolean(t.driveFileId),
    );
    if (targets.length > 0) {
      setHydratingPreview(true);
      void Promise.all(
        targets.map(async (t) => ({ id: t.id, url: await resolveMediaDataUrl(t) })),
      )
        .then((resolved) => {
          const map = new Map(resolved.map((r) => [r.id, r.url]));
          setPreviewImage((prev) => (prev && map.has(prev.id) ? { ...prev, dataUrl: map.get(prev.id)! } : prev));
          setPreviewPair((prev) =>
            prev
              ? {
                  before:
                    prev.before && map.has(prev.before.id)
                      ? { ...prev.before, dataUrl: map.get(prev.before.id)! }
                      : prev.before,
                  after:
                    prev.after && map.has(prev.after.id)
                      ? { ...prev.after, dataUrl: map.get(prev.after.id)! }
                      : prev.after,
                }
              : prev,
          );
        })
        .catch((err) => {
          reportResult({
            action: 'Load media from Google Drive',
            ok: false,
            detail: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => setHydratingPreview(false));
    }
  };

  const closeImagePreview = () => {
    previewDialog.current?.close();
    setPreviewImage(null);
    setPreviewPair(null);
  };

  const compressFilesList = async (
    files: FileList | File[],
    stage: 'before' | 'after' = 'after',
  ): Promise<TestEvidenceImage[]> => {
    const out: TestEvidenceImage[] = [];
    for (const file of Array.from(files).slice(0, 1)) {
      try {
        out.push(await prepareEvidenceMedia(file, file.name, stage));
      } catch (err) {
        reportResult({
          action: 'Attach media',
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return out;
  };

  const appendImagesToExecutedResult = (resultId: string, imgs: TestEvidenceImage[]) => {
    if (!imgs.length) return;
    setResults((prev) =>
      prev.map((r) => (r.id === resultId ? { ...r, evidenceImages: upsertScenarioEvidenceImages(r.evidenceImages, imgs) } : r))
    );
    const targetRun = testRuns.find((run) => run.id === executedRunId);
    if (targetRun) {
      onUpdateTestRun({
        ...targetRun,
        results: targetRun.results.map((r) =>
          r.id === resultId ? { ...r, evidenceImages: upsertScenarioEvidenceImages(r.evidenceImages, imgs) } : r
        ),
      });
    }
  };

  const removeImageFromExecutedResult = (resultId: string, imgId: string) => {
    setResults((prev) =>
      prev.map((r) => (r.id === resultId ? { ...r, evidenceImages: (r.evidenceImages ?? []).filter((i) => i.id !== imgId) } : r))
    );
    const targetRun = testRuns.find((run) => run.id === executedRunId);
    if (targetRun) {
      onUpdateTestRun({
        ...targetRun,
        results: targetRun.results.map((r) =>
          r.id === resultId ? { ...r, evidenceImages: (r.evidenceImages ?? []).filter((i) => i.id !== imgId) } : r
        ),
      });
    }
  };

  const renderEvidenceStrip = (
    images: TestEvidenceImage[] | undefined,
    onAddFiles: (files: FileList | File[], stage: 'before' | 'after') => void,
    onRemove: (imgId: string) => void,
  ) => {
    const normalized = upsertScenarioEvidenceImages([], images ?? []);
    const beforeImg = normalized.find((i) => i.stage === 'before');
    const afterImg = normalized.find((i) => i.stage === 'after');
    const slots: Array<{ stage: 'before' | 'after'; label: string; img?: TestEvidenceImage }> = [
      { stage: 'before', label: 'Before', img: beforeImg },
      { stage: 'after', label: 'After', img: afterImg },
    ];
    return (
      <div className="flex flex-wrap items-center gap-2">
        {slots.map(({ stage, label, img }) =>
          img ? (
            <div key={stage} className="relative group/img">
              {isVideoEvidence(img) ? (
                <div
                  title={`[${label.toUpperCase()} VIDEO] ${img.name} — click to play`}
                  onClick={() => openImagePreview(img, normalized)}
                  className="relative h-12 w-16 rounded border border-ui-border bg-black cursor-pointer hover:border-ui-accent overflow-hidden transition-colors"
                >
                  <video src={img.dataUrl} muted playsInline preload="metadata" className="h-full w-full object-cover opacity-85" />
                  <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <span className="w-5 h-5 rounded-full bg-black/70 text-white flex items-center justify-center">
                      <Play className="w-2.5 h-2.5 fill-current ml-0.5" />
                    </span>
                  </span>
                </div>
              ) : (
                <img
                  src={img.dataUrl}
                  alt={img.name}
                  title={`[${label.toUpperCase()}] ${img.name} — click to zoom`}
                  onClick={() => openImagePreview(img, normalized)}
                  className="h-12 w-16 object-cover rounded border border-ui-border cursor-pointer hover:border-ui-accent transition-colors"
                />
              )}
              <span
                className={`pointer-events-none absolute bottom-0.5 left-0.5 rounded px-1 text-[8px] font-bold uppercase leading-tight ${
                  stage === 'before' ? 'bg-ui-amber text-black' : 'bg-ui-green text-black'
                }`}
              >
                {label}
              </span>
              <button
                type="button"
                aria-label={`Remove ${img.name}`}
                onClick={() => onRemove(img.id)}
                className="hidden group-hover/img:flex absolute -top-1.5 -right-1.5 h-4 w-4 items-center justify-center rounded-full bg-ui-danger text-white text-[10px] shadow cursor-pointer"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            </div>
          ) : (
            <label
              key={stage}
              title={`Upload ${label.toUpperCase()} image or video`}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-[4px] border border-dashed text-[10.5px] cursor-pointer transition-colors ${
                stage === 'before'
                  ? 'border-ui-amber/40 text-ui-amber hover:border-ui-amber'
                  : 'border-ui-green/40 text-ui-green hover:border-ui-green'
              } bg-ui-canvas`}
            >
              <ImagePlus className="w-3 h-3" />
              <span>{label}</span>
              <input
                type="file"
                accept="image/*,video/webm,video/mp4,video/ogg,.webm,.mp4,.ogg,.mov"
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) {
                    onAddFiles(e.target.files, stage);
                  }
                  e.target.value = '';
                }}
              />
            </label>
          )
        )}
        {beforeImg && afterImg && (
          <button
            type="button"
            onClick={() => openImagePreview(afterImg, normalized)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[10.5px] text-ui-ink cursor-pointer"
          >
            <Columns2 className="w-3 h-3 text-ui-accent" />
            Compare
          </button>
        )}
      </div>
    );
  };

  const downloadFile = (content: string, filename: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleAddScenario = (preset?: Partial<TestScenario>) => {
    const targetFolder = selectedFolderId || rootFolderId || 'global';
    const next: TestScenario = {
      id: uid('scn'),
      folderId: targetFolder,
      name: preset?.name ?? `Scenario ${folderScenarios.length + 1}`,
      role: preset?.role ?? '',
      enabled: true,
      variables: preset?.variables ?? {},
      ...(preset?.expectedStatus ? { expectedStatus: preset.expectedStatus } : {}),
    };
    onChangeScenarios((prev) => [...prev, next]);
  };

  const handleAddRefactorCheck = () => {
    const targetFolder = selectedFolderId || rootFolderId || 'global';
    const next: TestScenario = {
      id: uid('scn'),
      folderId: targetFolder,
      name: `Visual / Refactor Check #${folderScenarios.length + 1}`,
      role: '',
      category: 'Refactor',
      enabled: true,
      variables: { page: '' },
    };
    onChangeScenarios((prev) => [...prev, next]);
  };

  const handleAddAuthPresets = () => {
    const targetFolder = rootFolderId || selectedFolderId || 'global';
    const existingNames = new Set(folderScenarios.map((s) => s.name.toLowerCase()));
    const presets: Array<Partial<TestScenario>> = [
      { name: 'Admin Valid', role: 'admin', variables: { email: 'admin@demo.com', password: 'Password123!' }, expectedStatus: 200 },
      { name: 'Staff Read-Only', role: 'staff', variables: { email: 'staff@demo.com', password: 'Password123!' }, expectedStatus: 403 },
      { name: 'Wrong Password', role: 'admin', variables: { email: 'admin@demo.com', password: 'wrong_password' }, expectedStatus: 401 },
    ];
    const toAdd = presets
      .filter((p) => p.name && !existingNames.has(p.name.toLowerCase()))
      .map((p) => ({
        id: uid('scn'),
        folderId: targetFolder,
        name: p.name!,
        role: p.role,
        enabled: true,
        variables: p.variables ?? {},
        expectedStatus: p.expectedStatus,
      }));
    if (toAdd.length === 0) {
      reportResult({ action: 'Add preset scenarios', ok: true, detail: 'Preset scenarios already exist in this collection.' });
      return;
    }
    onChangeScenarios((prev) => [...prev, ...toAdd]);
  };

  const handleImportScenarios = () => {
    try {
      const targetFolder = rootFolderId || selectedFolderId || 'global';
      const parsed = parseScenariosFromText(importText, targetFolder, () => uid('scn'));
      if (parsed.length === 0) {
        reportResult({ action: 'Import scenarios', ok: false, detail: 'No valid scenario rows found.' });
        return;
      }
      onChangeScenarios((prev) => [...prev, ...parsed]);
      setImportOpen(false);
    } catch (err) {
      reportResult({ action: 'Import scenarios', ok: false, detail: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleGenerateCasesFromEndpoints = () => {
    const existingReqIds = new Set(testCases.map((tc) => tc.requestId).filter(Boolean));
    const generated: TestCase[] = targetRequests
      .filter((req) => !existingReqIds.has(req.id))
      .map((req) => ({
        id: uid('tc'),
        sectionId: req.folderId || selectedFolderId,
        title: `${req.method} ${req.name}`,
        priority: 'medium',
        requestId: req.id,
        expectedResult: 'Status & assertions pass across active scenarios',
      }));
    if (generated.length === 0) {
      reportResult({ action: 'Generate test cases', ok: true, detail: 'All endpoints in this folder already have Test Cases.' });
      return;
    }
    onChangeTestCases((prev) => [...prev, ...generated]);
  };

  const selectedRun = testRuns.find((r) => r.id === activeRunId) ?? testRuns[0] ?? null;
  const selectedRunSummary = useMemo(
    () => computeTestRunSummary(selectedRun?.results ?? []),
    [selectedRun]
  );

  const selectedRunRoles = useMemo(() => {
    if (!selectedRun) return [];
    return Array.from(new Set(selectedRun.results.map((r) => r.role).filter(Boolean) as string[]));
  }, [selectedRun]);

  const filteredRunResults = useMemo(() => {
    if (!selectedRun) return [];
    return selectedRun.results.filter((item) => {
      if (runStatusFilter !== 'all' && item.status !== runStatusFilter) return false;
      if (runRoleFilter !== 'all' && (item.role || '') !== runRoleFilter) return false;
      return true;
    });
  }, [selectedRun, runStatusFilter, runRoleFilter]);

  const renderProgressBar = (sum: ReturnType<typeof computeTestRunSummary>) => {
    if (sum.total === 0) return null;
    const pPass = (sum.passed / sum.total) * 100;
    const pFail = (sum.failed / sum.total) * 100;
    const pBlock = (sum.blocked / sum.total) * 100;
    const pRetest = (sum.retest / sum.total) * 100;
    return (
      <div className="space-y-1.5">
        <div className="h-2 w-full rounded-full bg-ui-elevated overflow-hidden flex">
          {pPass > 0 && <div style={{ width: `${pPass}%` }} className="bg-ui-green h-full" title={`Passed: ${sum.passed}`} />}
          {pFail > 0 && <div style={{ width: `${pFail}%` }} className="bg-ui-danger h-full" title={`Failed: ${sum.failed}`} />}
          {pBlock > 0 && <div style={{ width: `${pBlock}%` }} className="bg-ui-amber h-full" title={`Blocked: ${sum.blocked}`} />}
          {pRetest > 0 && <div style={{ width: `${pRetest}%` }} className="bg-ui-sky h-full" title={`Retest: ${sum.retest}`} />}
        </div>
        <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono tabular-nums">
          <span className="text-ui-ink font-semibold">{sum.passRate}% Passed</span>
          <span className="text-ui-green">{sum.passed} Passed</span>
          <span className="text-ui-danger">{sum.failed} Failed</span>
          {sum.blocked > 0 && <span className="text-ui-amber">{sum.blocked} Blocked</span>}
          {sum.retest > 0 && <span className="text-ui-sky">{sum.retest} Retest</span>}
          {sum.untested > 0 && <span className="text-ui-muted">{sum.untested} Untested</span>}
          <span className="text-ui-muted ml-auto">Avg {sum.avgLatency} ms</span>
        </div>
      </div>
    );
  };

  const [expandedQaIds, setExpandedQaIds] = useState<Set<string>>(() => new Set());
  const [linkDraftByScn, setLinkDraftByScn] = useState<Record<string, { open: boolean; url: string; name: string }>>({});

  const toggleQaDetails = (id: string) => {
    setExpandedQaIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const formatNowQaDate = (): string => {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const readAttachmentFiles = async (files: FileList | File[]): Promise<TestScenarioAttachment[]> => {
    const MAX_ATT_BYTES = 5 * 1024 * 1024;
    const out: TestScenarioAttachment[] = [];
    for (const file of Array.from(files).slice(0, 5)) {
      if (file.size > MAX_ATT_BYTES) {
        reportResult({
          action: 'Upload attachment',
          ok: false,
          detail: `File "${file.name}" exceeds the 5 MiB limit.`,
        });
        continue;
      }
      try {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error(`Failed to read file ${file.name}`));
          reader.readAsDataURL(file);
        });
        out.push({
          id: uid('att'),
          name: file.name,
          kind: 'file',
          dataUrl,
          mimeType: file.type || 'application/octet-stream',
          sizeBytes: file.size,
          addedAt: new Date().toISOString(),
        });
      } catch (err) {
        reportResult({
          action: 'Upload attachment',
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return out;
  };

  return (
    <div className={`flex h-full min-h-0 bg-ui-canvas ${isResizingSidebar ? 'select-none' : ''}`}>
      {/* Left Configuration / Section Panel */}
      <aside
        style={{ width: sidebarWidth }}
        className="bg-ui-surface border-r border-ui-border flex flex-col shrink-0 min-w-[220px] max-w-[520px]"
      >
        <div className="px-3.5 h-[42px] flex items-center justify-between border-b border-ui-border gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="text-[13px] font-semibold text-ui-ink truncate">TestRail</h2>
            <span className="font-mono text-[10.5px] text-ui-muted shrink-0">
              {scenarios.length} scn
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              setAddSectionOpen((v) => !v);
              setAddSectionQuery('');
            }}
            title="Add a Section / Collection to TestRail on demand"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11px] font-medium text-ui-ink cursor-pointer shrink-0"
          >
            <FolderPlus className="w-3 h-3 text-ui-accent" />
            <span>Add Section</span>
          </button>
        </div>

        {/* Search & Filters */}
        <div className="p-2.5 border-b border-ui-border space-y-2 bg-ui-surface">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-ui-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={sectionSearch}
              onChange={(e) => setSectionSearch(e.target.value)}
              placeholder="Search section, scenario, role..."
              className="w-full h-[28px] pl-8 pr-7 bg-ui-canvas border border-ui-border rounded-[4px] text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
            />
            {sectionSearch && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSectionSearch('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-ui-muted hover:text-ui-ink cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <select
              aria-label="Filter sections"
              value={sectionFilter}
              onChange={(e) => setSectionFilter(e.target.value as 'with-scenarios' | 'with-images' | 'all')}
              className="h-[26px] px-2 rounded-[4px] border border-ui-border bg-ui-canvas text-[11px] text-ui-ink focus:outline-none focus:border-ui-accent"
            >
              <option value="with-scenarios">With Scenarios</option>
              <option value="with-images">With Before/After</option>
              <option value="all">All Sections</option>
            </select>
            <select
              aria-label="Filter by role"
              value={roleFilter}
              onChange={(e) => setRoleFilter(e.target.value)}
              className="h-[26px] px-2 rounded-[4px] border border-ui-border bg-ui-canvas text-[11px] text-ui-ink focus:outline-none focus:border-ui-accent"
            >
              <option value="all">All Roles</option>
              {allRoles.map((role) => (
                <option key={role} value={role}>
                  {role}
                </option>
              ))}
            </select>
          </div>

          {addSectionOpen && (
            <div className="p-2 rounded-[6px] border border-ui-accent/40 bg-ui-canvas space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-semibold text-ui-ink">
                <span>Select Collection / Folder</span>
                <button
                  type="button"
                  onClick={() => setAddSectionOpen(false)}
                  className="text-ui-muted hover:text-ui-ink cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <input
                type="text"
                value={addSectionQuery}
                onChange={(e) => setAddSectionQuery(e.target.value)}
                placeholder="Filter folder..."
                className="w-full h-[26px] px-2 rounded-[4px] border border-ui-border bg-ui-surface text-[11px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
              />
              <div className="max-h-36 overflow-y-auto space-y-1">
                {addableFolders.length === 0 ? (
                  <div className="text-[11px] text-ui-muted py-1.5 text-center">
                    All folders are already shown or none matched.
                  </div>
                ) : (
                  addableFolders.map((f) => {
                    const path = [...folderAncestors(f.id, folderById), f].map((folder) => folder.name).join(' / ');
                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => {
                          setPinnedFolderIds((prev) => new Set(prev).add(f.id));
                          setSelectedFolderId(f.id);
                          setSelectedScenarioIds(null);
                          setResults([]);
                          setAddSectionOpen(false);
                        }}
                        className="w-full flex items-center gap-1.5 px-2 py-1 rounded text-left text-[11px] text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated cursor-pointer"
                      >
                        <Folder className="w-3 h-3 shrink-0 text-ui-accent" />
                        <span title={path} className="truncate">{path}</span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>

        <div className="p-3 space-y-4 flex-1 overflow-y-auto">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="block text-[11px] font-semibold text-ui-secondary">
                Sections ({visibleFolders.length})
              </label>
              {(sectionSearch || roleFilter !== 'all' || sectionFilter !== 'with-scenarios') && (
                <button
                  type="button"
                  onClick={() => {
                    setSectionSearch('');
                    setRoleFilter('all');
                    setSectionFilter('with-scenarios');
                  }}
                  className="text-[10.5px] text-ui-accent hover:underline cursor-pointer"
                >
                  Reset
                </button>
              )}
            </div>
            {visibleFolders.length === 0 ? (
              <div className="p-3 rounded-[6px] border border-dashed border-ui-border bg-ui-canvas text-center space-y-2">
                <p className="text-[11.5px] text-ui-muted">
                  {sectionSearch || roleFilter !== 'all'
                    ? 'No sections match the current filter.'
                    : 'No sections with scenarios yet. Add a section on demand.'}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setAddSectionOpen(true)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded bg-ui-accent hover:bg-ui-accent-hover text-white text-[11px] font-medium cursor-pointer"
                  >
                    <FolderPlus className="w-3 h-3" />
                    Add Section
                  </button>
                  {sectionFilter !== 'all' && (
                    <button
                      type="button"
                      onClick={() => setSectionFilter('all')}
                      className="px-2 py-1 rounded border border-ui-border bg-ui-elevated text-[11px] text-ui-secondary hover:text-ui-ink cursor-pointer"
                    >
                      Show All
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-1.5">
                {visibleFolders.map((f) => {
                  const scnCount = directScenariosForFolder(f.id).length;
                  const caseCount = directCasesForFolder(f.id).length;
                  const reqCount = requestsByFolder.get(f.id)?.length ?? 0;
                  const active = f.id === selectedFolderId;
                  const path = [...folderAncestors(f.id, folderById), f].map((folder) => folder.name).join(' / ');
                  const canUnpin = pinnedFolderIds.has(f.id) && scnCount === 0 && caseCount === 0;
                  return (
                    <div
                      key={f.id}
                      onClick={() => {
                        setSelectedFolderId(f.id);
                        setSelectedScenarioIds(null);
                        setResults([]);
                      }}
                      className={`group w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-[6px] border text-left transition-colors cursor-pointer ${
                        active
                          ? 'bg-ui-elevated border-ui-accent/70 text-ui-ink'
                          : 'bg-ui-canvas border-ui-border text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated/60'
                      }`}
                    >
                      <span className="inline-flex items-center gap-2 min-w-0">
                        <Folder className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-ui-accent' : 'text-ui-secondary'}`} />
                        <span title={path} className="text-[12px] font-medium truncate">{path}</span>
                      </span>
                      <span className="inline-flex items-center gap-1.5 shrink-0 font-mono text-[10.5px] tabular-nums">
                        {scnCount > 0 ? (
                          <span className="px-1.5 py-0.5 rounded bg-ui-accent/15 text-ui-accent font-semibold">
                            {scnCount} scn
                          </span>
                        ) : (
                          <span className="text-ui-muted">{reqCount} req</span>
                        )}
                        {canUnpin && (
                          <button
                            type="button"
                            title="Remove section from TestRail list"
                            onClick={(e) => {
                              e.stopPropagation();
                              setPinnedFolderIds((prev) => {
                                const next = new Set(prev);
                                next.delete(f.id);
                                return next;
                              });
                            }}
                            className="opacity-0 group-hover:opacity-100 text-ui-muted hover:text-ui-danger cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {subTab === 'execute' && (
            <>
              {/* Scenario Picker for Run */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] font-semibold text-ui-secondary">
                    Scenarios ({scenariosToRun.length}/{folderScenarios.length})
                  </label>
                  <button
                    type="button"
                    onClick={() => setSubTab('cases')}
                    className="text-[11px] text-ui-accent hover:underline cursor-pointer"
                  >
                    Manage
                  </button>
                </div>
                {folderScenarios.length === 0 ? (
                  <div className="p-2.5 rounded-[6px] border border-dashed border-ui-border bg-ui-canvas text-[11px] text-ui-muted space-y-2">
                    <p>No scenarios yet (role/email/password). Runner will execute 1× using the active Environment.</p>
                    <button
                      type="button"
                      onClick={() => {
                        handleAddAuthPresets();
                        setSubTab('cases');
                      }}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-ui-accent hover:underline cursor-pointer"
                    >
                      <Sparkles className="w-3 h-3" />
                      Create Auth Preset Scenarios
                    </button>
                  </div>
                ) : (
                  <div className="max-h-40 overflow-y-auto space-y-1 rounded-[6px] border border-ui-border bg-ui-canvas p-1.5">
                    {folderScenarios.map((scn) => {
                      const checked = effectiveSelectedScenarioIds.has(scn.id);
                      return (
                        <label
                          key={scn.id}
                          className="flex items-center justify-between gap-2 px-1.5 py-1 rounded hover:bg-ui-elevated/60 cursor-pointer text-[11.5px]"
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleScenarioSelected(scn.id)}
                              className="ide-checkbox"
                            />
                            <span className="truncate text-ui-ink">{scn.name}</span>
                          </span>
                          {scn.role && (
                            <span className="shrink-0 rounded bg-ui-elevated px-1.5 py-0.5 font-mono text-[10px] text-ui-secondary">
                              {scn.role}
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <label className="block text-[11px] font-semibold text-ui-secondary">
                  Test Run Name (Optional)
                </label>
                <input
                  type="text"
                  value={runName}
                  onChange={(e) => setRunName(e.target.value)}
                  placeholder="e.g. Sprint 14 Auth Regression"
                  className="w-full h-[30px] px-2.5 bg-ui-canvas border border-ui-border rounded-[4px] text-[12px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <label className="block text-[11px] font-semibold text-ui-secondary">Delay (ms)</label>
                  <input
                    type="number"
                    min={0}
                    max={5000}
                    step={50}
                    value={delayMs}
                    onChange={(e) => setDelayMs(Math.max(0, Number(e.target.value) || 0))}
                    className="w-full h-[30px] px-2 bg-ui-canvas border border-ui-border rounded-[4px] font-mono text-[12px] text-ui-ink tabular-nums focus:outline-none focus:border-ui-accent"
                  />
                </div>
                <label className="flex items-end gap-2 pb-1.5 cursor-pointer text-[11px] text-ui-secondary">
                  <input
                    type="checkbox"
                    checked={blockOnFail}
                    onChange={(e) => setBlockOnFail(e.target.checked)}
                    className="ide-checkbox"
                  />
                  <span>Block on fail</span>
                </label>
              </div>

              <div className="p-2.5 rounded-[8px] bg-ui-canvas border border-ui-border space-y-1">
                <div className="text-[11px] font-semibold text-ui-secondary">Active Environment</div>
                <div className="text-[12px] font-medium text-ui-ink">{activeEnv?.name || 'None'}</div>
                <div className="text-[11px] text-ui-muted">
                  {targetRequests.length} endpoints × {Math.max(1, scenariosToRun.length)} {scenariosToRun.length > 0 ? 'scenarios' : 'default run'} ={' '}
                  <span className="text-ui-ink font-medium">{targetRequests.length * Math.max(1, scenariosToRun.length)} executions</span>
                </div>
              </div>

              <button
                type="button"
                disabled={running || targetRequests.length === 0}
                onClick={() => void handleRunCollection()}
                className="w-full h-[34px] inline-flex items-center justify-center gap-2 bg-ui-accent hover:bg-ui-accent-hover disabled:opacity-50 disabled:cursor-not-allowed text-white text-[13px] font-semibold rounded-[4px] transition-colors cursor-pointer"
              >
                {running ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Running ({progressText})...
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5 fill-current" />
                    {scenariosToRun.length > 0 ? `Run ${scenariosToRun.length} Scenarios` : 'Run Collection'}
                  </>
                )}
              </button>
            </>
          )}
        </div>
      </aside>

      {/* Resizable Divider */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize TestRail sidebar"
        onPointerDown={startSidebarResize}
        className={`w-1 shrink-0 cursor-col-resize transition-colors ${
          isResizingSidebar ? 'bg-ui-accent' : 'bg-transparent hover:bg-ui-accent/50'
        }`}
      />

      {/* Right Main Area */}
      <main className="flex-1 min-w-0 flex flex-col overflow-hidden">
        {/* Sub-tab Navigation Bar */}
        <div className="flex items-center justify-between px-4 h-[42px] bg-ui-surface border-b border-ui-border shrink-0">
          <nav aria-label="TestRail views" className="flex items-center gap-1">
            {[
              { id: 'execute' as const, label: 'Run & Execute', icon: <Play className="w-3.5 h-3.5" /> },
              { id: 'cases' as const, label: `Scenarios & Cases (${folderScenarios.length})`, icon: <ClipboardList className="w-3.5 h-3.5" /> },
              { id: 'runs' as const, label: `Test Runs (${testRuns.length})`, icon: <History className="w-3.5 h-3.5" /> },
            ].map((tab) => {
              const active = subTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSubTab(tab.id)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[4px] text-[12px] font-medium transition-colors cursor-pointer ${
                    active ? 'bg-ui-elevated text-ui-ink' : 'text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated/50'
                  }`}
                >
                  <span className={active ? 'text-ui-accent' : 'text-ui-muted'}>{tab.icon}</span>
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </nav>

          {subTab === 'execute' && results.length > 0 && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setResults([])}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-ui-elevated hover:bg-ui-hover border border-ui-border rounded-[4px] text-[11px] font-medium text-ui-secondary hover:text-ui-ink cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                Reset
              </button>
              <button
                type="button"
                onClick={() =>
                  downloadFile(
                    JSON.stringify({ runAt: new Date().toISOString(), summary, results }, null, 2),
                    `test-run-${Date.now()}.json`,
                    'application/json'
                  )
                }
                className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-ui-elevated hover:bg-ui-hover border border-ui-border rounded-[4px] text-[11px] font-medium text-ui-ink cursor-pointer"
              >
                <Download className="w-3 h-3" />
                JSON
              </button>
            </div>
          )}
        </div>

        {/* SUB-TAB 1: RUN & EXECUTE */}
        {subTab === 'execute' && (
          <div className="flex-1 overflow-auto p-5 space-y-4">
            {results.length > 0 && (
              <div className="p-3.5 rounded-[8px] bg-ui-surface border border-ui-border space-y-3">
                {renderProgressBar(summary)}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
                  <div className="p-2.5 rounded-[6px] bg-ui-canvas border border-ui-border">
                    <div className="text-[11px] text-ui-secondary">Executions</div>
                    <div className="text-[18px] font-semibold text-ui-ink font-mono tabular-nums mt-0.5">{summary.total}</div>
                  </div>
                  <div className="p-2.5 rounded-[6px] bg-ui-canvas border border-ui-border">
                    <div className="text-[11px] text-ui-secondary">Assertions Passed</div>
                    <div className="text-[18px] font-semibold text-ui-green font-mono tabular-nums mt-0.5">{summary.passedAssertions}</div>
                  </div>
                  <div className="p-2.5 rounded-[6px] bg-ui-canvas border border-ui-border">
                    <div className="text-[11px] text-ui-secondary">Assertions Failed</div>
                    <div className="text-[18px] font-semibold text-ui-danger font-mono tabular-nums mt-0.5">{summary.failedAssertions}</div>
                  </div>
                  <div className="p-2.5 rounded-[6px] bg-ui-canvas border border-ui-border">
                    <div className="text-[11px] text-ui-secondary">Avg Latency</div>
                    <div className="text-[18px] font-semibold text-ui-ink font-mono tabular-nums mt-0.5">{summary.avgLatency} ms</div>
                  </div>
                </div>
              </div>
            )}

            {results.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-20 text-center">
                <div className="w-11 h-11 rounded-[8px] bg-ui-surface border border-ui-border flex items-center justify-center mb-3">
                  <Play className="w-5 h-5 text-ui-accent" />
                </div>
                <h3 className="text-[14px] font-semibold text-ui-ink">Ready to run TestRail Scenarios</h3>
                <p className="text-[12px] text-ui-secondary mt-1 max-w-[440px]">
                  Select a section on the left, check the scenarios (role, email, password, expected status), then click{' '}
                  <strong className="text-ui-ink">Run Scenarios</strong> to execute all endpoint combinations in order.
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {results.map((item) => {
                  const expanded = expandedIds.has(item.id);
                  const statusStyle = item.httpStatus !== null ? getStatusColorClasses(item.httpStatus) : null;
                  const badge = STATUS_BADGE[item.status];
                  return (
                    <div
                      key={item.id}
                      className="rounded-[6px] border border-ui-border bg-ui-surface overflow-hidden"
                    >
                      <div
                        onClick={() => toggleExpand(item.id)}
                        className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 cursor-pointer hover:bg-ui-elevated/50 transition-colors"
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          {expanded ? (
                            <ChevronDown className="w-3.5 h-3.5 text-ui-muted shrink-0" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5 text-ui-muted shrink-0" />
                          )}
                          {item.status === 'passed' ? (
                            <CheckCircle2 className="w-4 h-4 text-ui-green shrink-0" />
                          ) : item.status === 'blocked' ? (
                            <Ban className="w-4 h-4 text-ui-amber shrink-0" />
                          ) : (
                            <XCircle className="w-4 h-4 text-ui-danger shrink-0" />
                          )}
                          <MethodBadge method={item.method} compact />
                          <span className="text-[12.5px] font-medium text-ui-ink truncate">
                            {item.requestName}
                          </span>
                          {item.scenarioName && (
                            <span className="inline-flex items-center gap-1 rounded border border-ui-accent/35 bg-ui-accent/10 px-1.5 py-0.5 text-[10.5px] font-medium text-ui-accent shrink-0">
                              {item.scenarioName}
                              {item.role ? ` (${item.role})` : ''}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-2.5 shrink-0 font-mono text-[11px] tabular-nums">
                          {(item.evidenceImages?.length ?? 0) > 0 && (
                            <span className="px-1.5 py-0.5 rounded bg-ui-elevated text-ui-secondary text-[10px]">
                              {item.evidenceImages!.length} img
                            </span>
                          )}
                          <span className={`px-1.5 py-0.5 rounded-[4px] border text-[10px] font-semibold ${badge.cls}`}>
                            {badge.label}
                          </span>
                          {statusStyle ? (
                            <span className={`px-1.5 py-0.5 rounded-[4px] ${statusStyle.bg} ${statusStyle.text}`}>
                              {item.httpStatus}
                            </span>
                          ) : (
                            <span className="px-1.5 py-0.5 rounded-[4px] bg-ui-elevated text-ui-muted">
                              {item.statusText}
                            </span>
                          )}
                          <span className="text-ui-secondary">{item.durationMs} ms</span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenRequest(item.requestId);
                            }}
                            title="Open in Workbench"
                            className="p-1 text-ui-secondary hover:text-ui-ink rounded hover:bg-ui-elevated cursor-pointer"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {expanded && (
                        <div
                          onPaste={(e: ClipboardEvent<HTMLDivElement>) => {
                            const files = extractClipboardImages(e.clipboardData);
                            if (files.length > 0) {
                              e.preventDefault();
                              void compressFilesList(files).then((imgs) => appendImagesToExecutedResult(item.id, imgs));
                            }
                          }}
                          className="px-4 py-3 border-t border-ui-border bg-ui-canvas space-y-2.5"
                        >
                          <div className="font-mono text-[11px] text-ui-secondary break-all">
                            {item.resolvedUrl}
                          </div>
                          {(item.error || item.comment) && (
                            <div className="text-[12px] text-ui-danger font-mono">
                              {item.error || item.comment}
                            </div>
                          )}
                          {item.assertionResults.length === 0 ? (
                            <div className="text-[11px] text-ui-muted">
                              No assertions configured for this endpoint.
                            </div>
                          ) : (
                            <div className="space-y-1">
                              {item.assertionResults.map((a) => (
                                <div key={a.ruleId} className="flex items-center justify-between text-[12px]">
                                  <span className={a.passed ? 'text-ui-green' : 'text-ui-danger'}>
                                    {a.passed ? 'PASS' : 'FAIL'} · {a.label}
                                  </span>
                                  <span className="font-mono text-[11px] text-ui-secondary">
                                    actual: {a.actual}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                          <div className="pt-1.5 border-t border-ui-border/60 flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] text-ui-muted">Evidence / Screenshots (supports Ctrl+V):</span>
                            {renderEvidenceStrip(
                              item.evidenceImages,
                              (files, stage) => void compressFilesList(files, stage).then((imgs) => appendImagesToExecutedResult(item.id, imgs)),
                              (imgId) => removeImageFromExecutedResult(item.id, imgId),
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* SUB-TAB 2: SCENARIOS & TEST CASES */}
        {subTab === 'cases' && (
          <div className="flex-1 overflow-auto p-5 space-y-6">
            {/* Scenarios Section */}
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-[14px] font-semibold text-ui-ink">
                    Test Scenarios &amp; Before / After Verification
                  </h3>
                  <p className="text-[11.5px] text-ui-secondary">
                    Add scenarios, dynamic variables (<code className="font-mono text-ui-ink">{'{{role}}'}</code>,{' '}
                    <code className="font-mono text-ui-ink">{'{{email}}'}</code>, etc.), QA notes, and{' '}
                    <strong className="text-ui-ink">Before / After</strong> screenshots for refactoring or optimization checks.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleAddRefactorCheck}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11.5px] text-ui-ink cursor-pointer"
                  >
                    <Columns2 className="w-3.5 h-3.5 text-ui-amber" />
                    + Before/After Check
                  </button>
                  <button
                    type="button"
                    onClick={handleAddAuthPresets}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11.5px] text-ui-ink cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5 text-ui-accent" />
                    Auth Presets
                  </button>
                  <button
                    type="button"
                    onClick={() => setImportOpen((v) => !v)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11.5px] text-ui-ink cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    Import CSV/JSON
                  </button>
                  {folderScenarios.length > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        downloadFile(
                          exportScenariosQaCsv(filteredFolderScenarios),
                          `qa-scenarios-${Date.now()}.csv`,
                          'text/csv;charset=utf-8'
                        )
                      }
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11.5px] text-ui-ink cursor-pointer"
                    >
                      <FileSpreadsheet className="w-3.5 h-3.5 text-ui-green" />
                      Export QA CSV
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleAddScenario()}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[4px] bg-ui-accent hover:bg-ui-accent-hover text-white text-[11.5px] font-semibold cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add Scenario
                  </button>
                </div>
              </div>

              {importOpen && (
                <div className="p-3 rounded-[6px] border border-ui-border bg-ui-surface space-y-2">
                  <div className="flex items-center justify-between text-[11.5px]">
                    <span className="font-semibold text-ui-ink">
                      Paste CSV (supports QA Sheet columns: Test ID #, Test Date/Time, Platform, Type, Scenario, Description, Expected, Result, Label, Test Note, PIC, Attachment, Comment or name,role,email,password) / JSON Array
                    </span>
                    <button type="button" onClick={() => setImportOpen(false)} className="text-ui-muted hover:text-ui-ink cursor-pointer">
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  <textarea
                    rows={5}
                    value={importText}
                    onChange={(e) => setImportText(e.target.value)}
                    placeholder={'name,role,email,password,expectedStatus\nAdmin Valid,admin,admin@example.com,Secret123!,200\nWrong Password,admin,admin@example.com,wrongpass,401'}
                    className="w-full rounded border border-ui-border bg-ui-canvas p-2 font-mono text-[11.5px] text-ui-ink focus:outline-none focus:border-ui-accent"
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={handleImportScenarios}
                      className="px-3 py-1 rounded bg-ui-accent text-white text-[11.5px] font-semibold hover:bg-ui-accent-hover cursor-pointer"
                    >
                      Import Rows
                    </button>
                  </div>
                </div>
              )}

              {folderScenarios.length > 0 && filteredFolderScenarios.length !== folderScenarios.length && (
                <div className="flex items-center justify-between px-3 py-1.5 rounded-[6px] border border-ui-accent/30 bg-ui-accent/5 text-[11.5px] text-ui-secondary">
                  <span>
                    Showing <strong className="text-ui-ink">{filteredFolderScenarios.length}</strong> of{' '}
                    <strong className="text-ui-ink">{folderScenarios.length}</strong> scenarios (filter active).
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setSectionSearch('');
                      setRoleFilter('all');
                      setSectionFilter('with-scenarios');
                    }}
                    className="text-ui-accent hover:underline cursor-pointer"
                  >
                    Clear filter
                  </button>
                </div>
              )}

              {filteredFolderScenarios.length === 0 ? (
                <div className="p-6 rounded-[6px] border border-dashed border-ui-border bg-ui-surface text-center text-[12px] text-ui-muted space-y-2">
                  <p>
                    {folderScenarios.length === 0
                      ? 'No scenarios in this section yet. Add scenarios on demand for multi-role tests, QA checklists, or Before/After refactor checks.'
                      : 'No scenarios match the current search/filter.'}
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {filteredFolderScenarios.map((scn) => {
                    const updateScn = (patch: Partial<TestScenario>) => {
                      onChangeScenarios((prev) => prev.map((item) => (item.id === scn.id ? { ...item, ...patch } : item)));
                    };
                    const normalizedImages = upsertScenarioEvidenceImages([], scn.evidenceImages ?? []);
                    const beforeImg = normalizedImages.find((img) => img.stage === 'before');
                    const afterImg = normalizedImages.find((img) => img.stage === 'after');
                    const varEntries = Object.entries(scn.variables ?? {});
                    const hasQaText = Boolean(
                      scn.description || scn.expected || scn.testNote || scn.comment
                    );
                    const qaExpanded = expandedQaIds.has(scn.id) || hasQaText;
                    const quickVarKeys = ['email', 'password', 'page'].filter(
                      (k) => !(k in (scn.variables ?? {}))
                    );

                    const addVariable = (key = '', value = '') => {
                      const nextKey = key || `var_${varEntries.length + 1}`;
                      updateScn({ variables: { ...(scn.variables ?? {}), [nextKey]: value } });
                    };
                    const renameVariable = (oldKey: string, newKey: string) => {
                      if (oldKey === newKey) return;
                      const nextVars: Record<string, string> = {};
                      for (const [k, v] of Object.entries(scn.variables ?? {})) {
                        nextVars[k === oldKey ? newKey : k] = v;
                      }
                      updateScn({ variables: nextVars });
                    };
                    const setVariableValue = (key: string, value: string) => {
                      updateScn({ variables: { ...(scn.variables ?? {}), [key]: value } });
                    };
                    const removeVariable = (key: string) => {
                      const nextVars = { ...(scn.variables ?? {}) };
                      delete nextVars[key];
                      updateScn({ variables: nextVars });
                    };

                    const attachToSlot = (files: FileList | File[], stage: 'before' | 'after') => {
                      void compressFilesList(files, stage).then((imgs) => {
                        if (!imgs.length) return;
                        updateScn({
                          evidenceImages: upsertScenarioEvidenceImage(normalizedImages, imgs[0]),
                        });
                      });
                    };
                    const removeFromSlot = (stage: 'before' | 'after') => {
                      updateScn({
                        evidenceImages: normalizedImages.filter((img) => img.stage !== stage),
                      });
                    };
                    const updateSlotCaption = (stage: 'before' | 'after', caption: string) => {
                      updateScn({
                        evidenceImages: normalizedImages.map((img) =>
                          img.stage === stage ? { ...img, caption: caption || undefined } : img
                        ),
                      });
                    };

                    const resultBadgeCls = scn.result
                      ? STATUS_BADGE[scn.result].cls
                      : 'bg-ui-canvas text-ui-secondary border-ui-border';

                    return (
                      <div
                        key={scn.id}
                        onPaste={(e: ClipboardEvent<HTMLDivElement>) => {
                          const files = extractClipboardImages(e.clipboardData);
                          if (files.length > 0) {
                            e.preventDefault();
                            const targetStage: 'before' | 'after' = beforeImg ? 'after' : 'before';
                            attachToSlot(files, targetStage);
                          }
                        }}
                        className={`rounded-[8px] border bg-ui-surface p-3.5 space-y-3 transition-colors [content-visibility:auto] [contain-intrinsic-size:auto_440px] ${
                          scn.enabled ? 'border-ui-border' : 'border-ui-border/50 opacity-70'
                        }`}
                      >
                        {/* Card Header: On + Test ID + Scenario Name + Result + Label + Actions */}
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="checkbox"
                            title="Enable scenario during Run"
                            checked={scn.enabled}
                            onChange={(e) => updateScn({ enabled: e.target.checked })}
                            className="ide-checkbox shrink-0"
                          />
                          <input
                            type="text"
                            value={scn.testId ?? ''}
                            placeholder="Test ID"
                            title="Test ID, e.g. L-P01"
                            onChange={(e) => updateScn({ testId: e.target.value || undefined })}
                            className="w-[104px] h-[30px] px-2 rounded border border-ui-border bg-ui-canvas font-mono text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                          />
                          <input
                            type="text"
                            value={scn.name}
                            placeholder="Scenario name..."
                            onChange={(e) => updateScn({ name: e.target.value })}
                            className="flex-1 min-w-[200px] h-[30px] px-2.5 rounded border border-ui-border bg-ui-canvas text-[12.5px] font-medium text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                          />
                          <select
                            aria-label="Scenario type"
                            value={scn.category ?? ''}
                            onChange={(e) => updateScn({ category: e.target.value || undefined })}
                            className="h-[30px] px-2 rounded border border-ui-border bg-ui-canvas text-[11.5px] text-ui-ink focus:outline-none focus:border-ui-accent"
                          >
                            <option value="">Type...</option>
                            <option value="Implementation">Implementation</option>
                            <option value="Optimization">Optimization</option>
                            <option value="Refactor">Refactor</option>
                            <option value="Bug Fix">Bug Fix</option>
                            <option value="Testing">Testing</option>
                          </select>
                          <select
                            aria-label="Scenario result"
                            value={scn.result ?? ''}
                            onChange={(e) =>
                              updateScn({
                                result: (e.target.value || undefined) as TestStatus | undefined,
                              })
                            }
                            className={`h-[30px] px-2 rounded border text-[11.5px] font-semibold focus:outline-none ${resultBadgeCls}`}
                          >
                            <option value="">Result...</option>
                            <option value="passed">Pass</option>
                            <option value="failed">Fail</option>
                            <option value="blocked">Blocked</option>
                            <option value="retest">Retest</option>
                            <option value="untested">Untested</option>
                          </select>
                          <input
                            type="text"
                            list="testrail-label-suggestions"
                            value={scn.label ?? ''}
                            placeholder="Label (Positive/Negative)"
                            onChange={(e) => updateScn({ label: e.target.value || undefined })}
                            className="w-[130px] h-[30px] px-2 rounded border border-ui-border bg-ui-canvas text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                          />
                          {beforeImg && afterImg && (
                            <button
                              type="button"
                              onClick={() => openImagePreview(afterImg, normalizedImages)}
                              title="Compare Before vs After side-by-side"
                              className="inline-flex items-center gap-1 h-[30px] px-2.5 rounded border border-ui-accent/40 bg-ui-accent/10 hover:bg-ui-accent/20 text-[11.5px] font-medium text-ui-accent cursor-pointer shrink-0"
                            >
                              <Columns2 className="w-3.5 h-3.5" />
                              Compare
                            </button>
                          )}
                          <button
                            type="button"
                            aria-label={`Delete scenario ${scn.name}`}
                            onClick={() => onChangeScenarios((prev) => prev.filter((item) => item.id !== scn.id))}
                            className="p-1.5 text-ui-muted hover:text-ui-danger rounded hover:bg-ui-elevated cursor-pointer shrink-0"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        {/* Card Body: Left (Meta + Flexible Variables + Optional QA Details) | Right (2-Slot Before/After) */}
                        <div className="grid grid-cols-1 xl:grid-cols-[1fr_296px] gap-4 items-start">
                          {/* Left Column */}
                          <div className="space-y-3 min-w-0">
                            {/* Compact Optional Metadata Row */}
                            <div className="grid grid-cols-2 md:grid-cols-3 2xl:grid-cols-5 gap-2">
                              <div className="space-y-0.5">
                                <label className="text-[10px] font-semibold uppercase tracking-wide text-ui-muted">Role</label>
                                <input
                                  type="text"
                                  value={scn.role ?? ''}
                                  placeholder="manager / admin"
                                  onChange={(e) => updateScn({ role: e.target.value })}
                                  className="w-full h-[27px] px-2 rounded border border-ui-border bg-ui-canvas font-mono text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                                />
                              </div>
                              <div className="space-y-0.5">
                                <label className="text-[10px] font-semibold uppercase tracking-wide text-ui-muted">Platform</label>
                                <input
                                  type="text"
                                  list="testrail-platform-suggestions"
                                  value={scn.platform ?? ''}
                                  placeholder="InAct Web / API"
                                  onChange={(e) => updateScn({ platform: e.target.value || undefined })}
                                  className="w-full h-[27px] px-2 rounded border border-ui-border bg-ui-canvas text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                                />
                              </div>
                              <div className="space-y-0.5">
                                <label className="text-[10px] font-semibold uppercase tracking-wide text-ui-muted">PIC</label>
                                <input
                                  type="text"
                                  value={scn.pic ?? ''}
                                  placeholder="QA / Dev"
                                  onChange={(e) => updateScn({ pic: e.target.value || undefined })}
                                  className="w-full h-[27px] px-2 rounded border border-ui-border bg-ui-canvas text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                                />
                              </div>
                              <div className="space-y-0.5">
                                <div className="flex items-center justify-between">
                                  <label className="text-[10px] font-semibold uppercase tracking-wide text-ui-muted">Test Date/Time</label>
                                  <button
                                    type="button"
                                    title="Fill current date & time"
                                    onClick={() => updateScn({ testedAt: formatNowQaDate() })}
                                    className="inline-flex items-center gap-0.5 text-[9.5px] text-ui-accent hover:underline cursor-pointer"
                                  >
                                    <Clock className="w-2.5 h-2.5" />
                                    Now
                                  </button>
                                </div>
                                <input
                                  type="text"
                                  value={scn.testedAt ?? ''}
                                  placeholder="22-05-2026"
                                  onChange={(e) => updateScn({ testedAt: e.target.value || undefined })}
                                  className="w-full h-[27px] px-2 rounded border border-ui-border bg-ui-canvas font-mono text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                                />
                              </div>
                              <div className="space-y-0.5">
                                <label className="text-[10px] font-semibold uppercase tracking-wide text-ui-muted">Exp. HTTP</label>
                                <input
                                  type="number"
                                  min={100}
                                  max={599}
                                  value={scn.expectedStatus ?? ''}
                                  placeholder="200"
                                  onChange={(e) => {
                                    const val = Number(e.target.value);
                                    updateScn({ expectedStatus: Number.isFinite(val) && val > 0 ? val : undefined });
                                  }}
                                  className="w-full h-[27px] px-2 rounded border border-ui-border bg-ui-canvas font-mono text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                                />
                              </div>
                            </div>

                            {/* Dynamic Key-Value Variables */}
                            <div className="rounded-[6px] border border-ui-border/80 bg-ui-canvas p-2.5 space-y-2">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-[11px] font-semibold text-ui-secondary">
                                  Variables ({varEntries.length})
                                </span>
                                <div className="flex flex-wrap items-center gap-1">
                                  {quickVarKeys.map((k) => (
                                    <button
                                      key={k}
                                      type="button"
                                      onClick={() => addVariable(k, '')}
                                      className="px-1.5 py-0.5 rounded border border-ui-border bg-ui-surface hover:bg-ui-elevated text-[10.5px] font-mono text-ui-secondary hover:text-ui-ink cursor-pointer"
                                    >
                                      + {k}
                                    </button>
                                  ))}
                                  <button
                                    type="button"
                                    onClick={() => addVariable()}
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-ui-accent/40 bg-ui-accent/10 hover:bg-ui-accent/20 text-[10.5px] font-medium text-ui-accent cursor-pointer"
                                  >
                                    <Plus className="w-2.5 h-2.5" />
                                    Variable
                                  </button>
                                </div>
                              </div>

                              {varEntries.length === 0 ? (
                                <div className="text-[11px] text-ui-muted">
                                  No variables yet. Add variables like <code className="font-mono">email</code>,{' '}
                                  <code className="font-mono">password</code>, or <code className="font-mono">page</code> as needed.
                                </div>
                              ) : (
                                <div className="space-y-1.5">
                                  {varEntries.map(([k, v], idx) => (
                                    <div key={`${scn.id}-var-${idx}`} className="flex items-center gap-1.5">
                                      <input
                                        type="text"
                                        value={k}
                                        placeholder="key"
                                        onChange={(e) => renameVariable(k, e.target.value)}
                                        className="w-[130px] shrink-0 h-[26px] px-2 rounded border border-ui-border bg-ui-surface font-mono text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                                      />
                                      <span className="text-ui-muted text-[11px] font-mono">=</span>
                                      <input
                                        type="text"
                                        value={v}
                                        placeholder="value"
                                        onChange={(e) => setVariableValue(k, e.target.value)}
                                        className="flex-1 min-w-0 h-[26px] px-2 rounded border border-ui-border bg-ui-surface font-mono text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                                      />
                                      <button
                                        type="button"
                                        aria-label={`Remove variable ${k}`}
                                        onClick={() => removeVariable(k)}
                                        className="p-1 text-ui-muted hover:text-ui-danger cursor-pointer shrink-0"
                                      >
                                        <X className="w-3.5 h-3.5" />
                                      </button>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>

                            {/* Collapsible QA Sheet Details (Description, Expected, Test Note, Comment) */}
                            <div className="space-y-2">
                              <button
                                type="button"
                                onClick={() => toggleQaDetails(scn.id)}
                                className="inline-flex items-center gap-1.5 text-[11px] font-medium text-ui-secondary hover:text-ui-ink cursor-pointer"
                              >
                                {qaExpanded ? (
                                  <ChevronDown className="w-3.5 h-3.5" />
                                ) : (
                                  <ChevronRight className="w-3.5 h-3.5" />
                                )}
                                <span>QA Sheet Details (Description, Expected, Test Note, Comment)</span>
                              </button>

                              {qaExpanded && (
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 pt-1">
                                  <div className="space-y-1">
                                    <label className="text-[10.5px] font-semibold text-ui-secondary">Description</label>
                                    <textarea
                                      rows={2}
                                      value={scn.description ?? ''}
                                      placeholder="Test steps / input fields..."
                                      onChange={(e) => updateScn({ description: e.target.value || undefined })}
                                      className="w-full rounded border border-ui-border bg-ui-canvas p-2 text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                                    />
                                  </div>
                                  <div className="space-y-1">
                                    <label className="text-[10.5px] font-semibold text-ui-secondary">Expected</label>
                                    <textarea
                                      rows={2}
                                      value={scn.expected ?? ''}
                                      placeholder="Expected result (e.g. no visual regression after refactor)..."
                                      onChange={(e) => updateScn({ expected: e.target.value || undefined })}
                                      className="w-full rounded border border-ui-border bg-ui-canvas p-2 text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                                    />
                                  </div>
                                  <div className="space-y-1">
                                    <label className="text-[10.5px] font-semibold text-ui-secondary">Test Note</label>
                                    <textarea
                                      rows={2}
                                      value={scn.testNote ?? ''}
                                      placeholder="Verification notes / checklist..."
                                      onChange={(e) => updateScn({ testNote: e.target.value || undefined })}
                                      className="w-full rounded border border-ui-border bg-ui-canvas p-2 text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                                    />
                                  </div>
                                  <div className="space-y-1">
                                    <label className="text-[10.5px] font-semibold text-ui-secondary">Comment</label>
                                    <textarea
                                      rows={2}
                                      value={scn.comment ?? ''}
                                      placeholder="Additional comments..."
                                      onChange={(e) => updateScn({ comment: e.target.value || undefined })}
                                      className="w-full rounded border border-ui-border bg-ui-canvas p-2 text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                                    />
                                  </div>
                                </div>
                              )}
                            </div>
                          </div>

                          {/* Right Column: Strictly 2-Slot Before / After Evidence */}
                          <div className="space-y-1.5">
                            <div className="flex items-center justify-between">
                              <span className="text-[11px] font-semibold text-ui-secondary">
                                Before / After (Max 2)
                              </span>
                              <span className="text-[10px] text-ui-muted">Ctrl+V to paste</span>
                            </div>
                            <div className="grid grid-cols-2 gap-2.5">
                              {(
                                [
                                  { stage: 'before' as const, label: 'BEFORE', img: beforeImg, borderCls: 'border-ui-amber/40', badgeCls: 'bg-ui-amber text-black', textCls: 'text-ui-amber' },
                                  { stage: 'after' as const, label: 'AFTER', img: afterImg, borderCls: 'border-ui-green/40', badgeCls: 'bg-ui-green text-black', textCls: 'text-ui-green' },
                                ]
                              ).map(({ stage, label, img, borderCls, badgeCls, textCls }) => (
                                <div
                                  key={stage}
                                  className={`rounded-[6px] border ${img ? borderCls : 'border-dashed border-ui-border'} bg-ui-canvas overflow-hidden flex flex-col`}
                                >
                                  {img ? (
                                    <>
                                      <div className="relative group/slot">
                                        {(() => {
                                          const src = img.dataUrl || hydratedDataById[img.id] || '';
                                          if (isVideoEvidence(img)) {
                                            return (
                                              <div
                                                title={`[${label} VIDEO] ${img.name} — click to play / compare`}
                                                onClick={() => openImagePreview(img, normalizedImages)}
                                                className="relative h-24 w-full bg-black cursor-pointer overflow-hidden"
                                              >
                                                {src && (
                                                  <video
                                                    src={src}
                                                    muted
                                                    playsInline
                                                    preload="metadata"
                                                    className="h-24 w-full object-cover opacity-85 group-hover/slot:opacity-100 transition-opacity"
                                                  />
                                                )}
                                                <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
                                                  <span className="w-7 h-7 rounded-full bg-black/70 border border-white/25 text-white flex items-center justify-center shadow">
                                                    <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                                                  </span>
                                                </span>
                                                <span className="pointer-events-none absolute bottom-1 right-1 rounded bg-black/75 px-1 py-0.5 font-mono text-[8.5px] font-semibold uppercase text-white">
                                                  VIDEO
                                                </span>
                                              </div>
                                            );
                                          }
                                          if (src) {
                                            return (
                                              <img
                                                src={src}
                                                alt={img.name}
                                                title={`[${label}] ${img.name} — click to zoom / compare`}
                                                onClick={() => openImagePreview(img, normalizedImages)}
                                                className="h-24 w-full object-cover cursor-pointer hover:opacity-90 transition-opacity"
                                              />
                                            );
                                          }
                                          return (
                                            <button
                                              type="button"
                                              onClick={() => openImagePreview(img, normalizedImages)}
                                              title={`[${label}] ${img.name} — stored on Google Drive, click to view`}
                                              className="h-24 w-full flex flex-col items-center justify-center gap-1 px-2 text-center bg-ui-elevated/40 hover:bg-ui-elevated cursor-pointer"
                                            >
                                              <ImagePlus className="w-4 h-4 text-ui-accent" />
                                              <span className="text-[10px] text-ui-secondary truncate max-w-full">{img.name}</span>
                                            </button>
                                          );
                                        })()}
                                        <span className={`pointer-events-none absolute top-1 left-1 rounded px-1.5 py-0.5 text-[9px] font-bold uppercase leading-none ${badgeCls}`}>
                                          {label}
                                        </span>
                                      </div>
                                      <div className="flex items-center justify-between gap-1 px-1.5 py-1 border-t border-ui-border bg-ui-surface">
                                        <label className="text-[10px] text-ui-secondary hover:text-ui-ink cursor-pointer truncate">
                                          Replace
                                          <input
                                            type="file"
                                            accept="image/*,video/webm,video/mp4,video/ogg,.webm,.mp4,.ogg,.mov"
                                            className="hidden"
                                            onChange={(e) => {
                                              if (e.target.files?.length) attachToSlot(e.target.files, stage);
                                              e.target.value = '';
                                            }}
                                          />
                                        </label>
                                        <button
                                          type="button"
                                          aria-label={`Remove ${label} image`}
                                          onClick={() => removeFromSlot(stage)}
                                          className="text-ui-muted hover:text-ui-danger cursor-pointer"
                                        >
                                          <Trash2 className="w-3 h-3" />
                                        </button>
                                      </div>
                                      <input
                                        type="text"
                                        value={img.caption ?? ''}
                                        placeholder={`${stage === 'before' ? 'Before' : 'After'} note (optional)...`}
                                        onChange={(e) => updateSlotCaption(stage, e.target.value)}
                                        className="w-full h-[24px] px-1.5 border-t border-ui-border bg-ui-canvas text-[10.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:bg-ui-surface"
                                      />
                                    </>
                                  ) : (
                                    <label className="h-[121px] flex flex-col items-center justify-center gap-1.5 p-2 text-center cursor-pointer hover:bg-ui-elevated/40 transition-colors">
                                      <ImagePlus className={`w-4 h-4 ${textCls}`} />
                                      <span className={`text-[10.5px] font-semibold ${textCls}`}>+ {label}</span>
                                      <span className="text-[9.5px] text-ui-muted">Image / Video</span>
                                      <input
                                        type="file"
                                        accept="image/*,video/webm,video/mp4,video/ogg,.webm,.mp4,.ogg,.mov"
                                        className="hidden"
                                        onChange={(e) => {
                                          if (e.target.files?.length) attachToSlot(e.target.files, stage);
                                          e.target.value = '';
                                        }}
                                      />
                                    </label>
                                  )}
                                </div>
                              ))}
                            </div>

                            {/* Dedicated Attachments (Files & Links — matching QA Sheet Attachment column) */}
                            <div className="pt-2 border-t border-ui-border/70 space-y-1.5">
                              <div className="flex items-center justify-between gap-1.5">
                                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-ui-secondary">
                                  <Paperclip className="w-3 h-3" />
                                  Attachments ({scn.attachments?.length ?? 0})
                                </span>
                                <div className="flex items-center gap-1">
                                  <label className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-ui-border bg-ui-canvas hover:bg-ui-elevated text-[10.5px] text-ui-secondary hover:text-ui-ink cursor-pointer">
                                    <Upload className="w-2.5 h-2.5" />
                                    File
                                    <input
                                      type="file"
                                      multiple
                                      className="hidden"
                                      onChange={(e) => {
                                        if (e.target.files?.length) {
                                          void readAttachmentFiles(e.target.files).then((added) => {
                                            if (added.length > 0) {
                                              updateScn({ attachments: [...(scn.attachments ?? []), ...added] });
                                            }
                                          });
                                        }
                                        e.target.value = '';
                                      }}
                                    />
                                  </label>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setLinkDraftByScn((prev) => ({
                                        ...prev,
                                        [scn.id]: {
                                          open: !prev[scn.id]?.open,
                                          url: prev[scn.id]?.url ?? '',
                                          name: prev[scn.id]?.name ?? '',
                                        },
                                      }))
                                    }
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-ui-border bg-ui-canvas hover:bg-ui-elevated text-[10.5px] text-ui-secondary hover:text-ui-ink cursor-pointer"
                                  >
                                    <Link2 className="w-2.5 h-2.5" />
                                    Link
                                  </button>
                                </div>
                              </div>

                              {linkDraftByScn[scn.id]?.open && (
                                <div className="p-2 rounded-[6px] border border-ui-accent/40 bg-ui-canvas space-y-1.5">
                                  <input
                                    type="url"
                                    value={linkDraftByScn[scn.id]?.url ?? ''}
                                    placeholder="https://drive.google.com/..."
                                    onChange={(e) =>
                                      setLinkDraftByScn((prev) => ({
                                        ...prev,
                                        [scn.id]: { ...prev[scn.id], open: true, url: e.target.value },
                                      }))
                                    }
                                    className="w-full h-[25px] px-2 rounded border border-ui-border bg-ui-surface text-[11px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                                  />
                                  <div className="flex items-center gap-1">
                                    <input
                                      type="text"
                                      value={linkDraftByScn[scn.id]?.name ?? ''}
                                      placeholder="Label (optional)"
                                      onChange={(e) =>
                                        setLinkDraftByScn((prev) => ({
                                          ...prev,
                                          [scn.id]: { ...prev[scn.id], open: true, name: e.target.value },
                                        }))
                                      }
                                      className="flex-1 min-w-0 h-[25px] px-2 rounded border border-ui-border bg-ui-surface text-[11px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                                    />
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const draft = linkDraftByScn[scn.id];
                                        const rawUrl = draft?.url?.trim() ?? '';
                                        if (!rawUrl) return;
                                        const att: TestScenarioAttachment = {
                                          id: uid('att'),
                                          name: draft?.name?.trim() || rawUrl.replace(/^https?:\/\//i, '').slice(0, 48),
                                          kind: 'link',
                                          url: rawUrl,
                                          addedAt: new Date().toISOString(),
                                        };
                                        updateScn({ attachments: [...(scn.attachments ?? []), att] });
                                        setLinkDraftByScn((prev) => ({
                                          ...prev,
                                          [scn.id]: { open: false, url: '', name: '' },
                                        }));
                                      }}
                                      className="h-[25px] px-2 rounded bg-ui-accent hover:bg-ui-accent-hover text-white text-[10.5px] font-semibold cursor-pointer shrink-0"
                                    >
                                      Add
                                    </button>
                                  </div>
                                </div>
                              )}

                              {(scn.attachments?.length ?? 0) > 0 && (
                                <div className="space-y-1 max-h-28 overflow-y-auto">
                                  {(scn.attachments ?? []).map((att) => {
                                    const isImageFile = Boolean((att.dataUrl || att.driveFileId) && att.mimeType?.startsWith('image/'));
                                    const isVideoFileAtt = isVideoAttachment(att);
                                    const attSrc = att.dataUrl || hydratedDataById[att.id] || '';
                                    return (
                                      <div
                                        key={att.id}
                                        className="flex items-center justify-between gap-1.5 px-2 py-1 rounded border border-ui-border bg-ui-canvas text-[11px]"
                                      >
                                        <div className="flex items-center gap-1.5 min-w-0 flex-1">
                                          {att.kind === 'link' ? (
                                            <Link2 className="w-3 h-3 text-ui-sky shrink-0" />
                                          ) : isVideoFileAtt ? (
                                            <Play className="w-3 h-3 text-ui-accent shrink-0" />
                                          ) : (
                                            <Paperclip className="w-3 h-3 text-ui-secondary shrink-0" />
                                          )}
                                          {att.kind === 'link' && att.url ? (
                                            <a
                                              href={att.url}
                                              target="_blank"
                                              rel="noreferrer"
                                              title={att.url}
                                              className="truncate text-ui-accent hover:underline"
                                            >
                                              {att.name}
                                            </a>
                                          ) : (isImageFile || isVideoFileAtt) && (attSrc || att.driveFileId) ? (
                                            <button
                                              type="button"
                                              onClick={() =>
                                                openImagePreview({
                                                  id: att.id,
                                                  name: att.name,
                                                  dataUrl: attSrc
                                                    ? (isVideoFileAtt
                                                      ? playableVideoDataUrl(attSrc, att.name, att.mimeType)
                                                      : attSrc)
                                                    : '',
                                                  addedAt: att.addedAt,
                                                  mediaType: isVideoFileAtt ? 'video' : 'image',
                                                  driveFileId: att.driveFileId,
                                                  driveUrl: att.driveUrl,
                                                })
                                              }
                                              title={isVideoFileAtt ? `${att.name} — click to watch video` : `${att.name} — click to preview`}
                                              className="truncate text-left text-ui-ink hover:text-ui-accent cursor-pointer"
                                            >
                                              {att.name}
                                            </button>
                                          ) : attSrc ? (
                                            <a
                                              href={attSrc}
                                              download={att.name}
                                              title={`Download ${att.name}`}
                                              className="truncate text-ui-ink hover:text-ui-accent hover:underline"
                                            >
                                              {att.name}
                                            </a>
                                          ) : att.driveFileId ? (
                                            <button
                                              type="button"
                                              onClick={() =>
                                                void resolveMediaDataUrl(
                                                  { id: att.id, name: att.name, driveFileId: att.driveFileId },
                                                  att.mimeType,
                                                ).then((url) => {
                                                  if (!url) return;
                                                  const a = document.createElement('a');
                                                  a.href = url;
                                                  a.download = att.name;
                                                  a.click();
                                                })
                                              }
                                              title={`Download ${att.name} from Google Drive`}
                                              className="truncate text-left text-ui-ink hover:text-ui-accent hover:underline cursor-pointer"
                                            >
                                              {att.name}
                                            </button>
                                          ) : (
                                            <span className="truncate text-ui-ink">{att.name}</span>
                                          )}
                                          {att.sizeBytes !== undefined && (
                                            <span className="font-mono text-[9.5px] text-ui-muted shrink-0">
                                              {formatBytes(att.sizeBytes)}
                                            </span>
                                          )}
                                        </div>
                                        <button
                                          type="button"
                                          aria-label={`Remove attachment ${att.name}`}
                                          onClick={() =>
                                            updateScn({
                                              attachments: (scn.attachments ?? []).filter((a) => a.id !== att.id),
                                            })
                                          }
                                          className="text-ui-muted hover:text-ui-danger cursor-pointer shrink-0"
                                        >
                                          <X className="w-3 h-3" />
                                        </button>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              <datalist id="testrail-platform-suggestions">
                <option value="InAct Web" />
                <option value="InAct Mobile" />
                <option value="API" />
                <option value="Web" />
                <option value="Desktop" />
              </datalist>
              <datalist id="testrail-label-suggestions">
                <option value="Positive" />
                <option value="Negative" />
                <option value="Refactor" />
                <option value="Regression" />
                <option value="Smoke" />
              </datalist>
            </section>

            {/* Test Cases Repository Section */}
            <section className="space-y-3 border-t border-ui-border pt-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-[14px] font-semibold text-ui-ink">Test Cases Repository</h3>
                  <p className="text-[11.5px] text-ui-secondary">
                    Structured TestRail-style test case documentation (Priority, Preconditions, Expected Result) linked to endpoints.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleGenerateCasesFromEndpoints}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11.5px] text-ui-ink cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5 text-ui-accent" />
                  Generate from Endpoints
                </button>
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const title = newCaseTitle.trim();
                  if (!title) return;
                  onChangeTestCases((prev) => [
                    ...prev,
                    {
                      id: uid('tc'),
                      sectionId: selectedFolderId || rootFolderId,
                      title,
                      priority: newCasePriority,
                      requestId: newCaseRequestId || undefined,
                      expectedResult: newCaseExpected.trim() || undefined,
                    },
                  ]);
                  setNewCaseTitle('');
                  setNewCaseExpected('');
                }}
                className="grid grid-cols-1 md:grid-cols-[1.5fr_110px_1fr_1.2fr_auto] gap-2 p-2.5 rounded-[6px] border border-ui-border bg-ui-surface"
              >
                <input
                  type="text"
                  value={newCaseTitle}
                  onChange={(e) => setNewCaseTitle(e.target.value)}
                  placeholder="Test case title (e.g. Login with valid & invalid roles)..."
                  className="h-[28px] px-2 rounded border border-ui-border bg-ui-canvas text-[12px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                />
                <select
                  value={newCasePriority}
                  onChange={(e) => setNewCasePriority(e.target.value as TestCase['priority'])}
                  className="h-[28px] px-2 rounded border border-ui-border bg-ui-canvas text-[11.5px] text-ui-ink focus:outline-none"
                >
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                  <option value="critical">Critical</option>
                </select>
                <select
                  value={newCaseRequestId}
                  onChange={(e) => setNewCaseRequestId(e.target.value)}
                  className="h-[28px] px-2 rounded border border-ui-border bg-ui-canvas text-[11.5px] text-ui-ink focus:outline-none"
                >
                  <option value="">(No linked endpoint)</option>
                  {targetRequests.map((req) => (
                    <option key={req.id} value={req.id}>
                      {req.method} {req.name}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={newCaseExpected}
                  onChange={(e) => setNewCaseExpected(e.target.value)}
                  placeholder="Expected result..."
                  className="h-[28px] px-2 rounded border border-ui-border bg-ui-canvas text-[12px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                />
                <button
                  type="submit"
                  className="h-[28px] px-3 rounded bg-ui-accent hover:bg-ui-accent-hover text-white text-[11.5px] font-semibold cursor-pointer"
                >
                  Add Case
                </button>
              </form>

              {folderCases.length === 0 ? (
                <div className="p-5 rounded-[6px] border border-dashed border-ui-border bg-ui-surface text-center text-[12px] text-ui-muted">
                  No Test Cases in this section yet.
                </div>
              ) : (
                <div className="space-y-1.5">
                  {folderCases.map((tc) => {
                    const linkedReq = requests.find((r) => r.id === tc.requestId);
                    const isEditing = editingCaseId === tc.id;
                    if (isEditing) {
                      return (
                        <form
                          key={tc.id}
                          onSubmit={(e) => {
                            e.preventDefault();
                            const trimmed = editCaseDraft.title.trim();
                            if (!trimmed) return;
                            onChangeTestCases((prev) =>
                              prev.map((item) =>
                                item.id === tc.id
                                  ? {
                                      ...item,
                                      title: trimmed,
                                      priority: editCaseDraft.priority,
                                      requestId: editCaseDraft.requestId || undefined,
                                      preconditions: editCaseDraft.preconditions.trim() || undefined,
                                      expectedResult: editCaseDraft.expectedResult.trim() || undefined,
                                    }
                                  : item
                              )
                            );
                            setEditingCaseId(null);
                          }}
                          className="p-3 rounded-[6px] border border-ui-accent/60 bg-ui-surface space-y-2"
                        >
                          <div className="grid grid-cols-1 md:grid-cols-[1.5fr_110px_1fr] gap-2">
                            <input
                              type="text"
                              value={editCaseDraft.title}
                              onChange={(e) => setEditCaseDraft((d) => ({ ...d, title: e.target.value }))}
                              placeholder="Test case title..."
                              className="h-[28px] px-2 rounded border border-ui-border bg-ui-canvas text-[12px] text-ui-ink focus:outline-none focus:border-ui-accent"
                            />
                            <select
                              value={editCaseDraft.priority}
                              onChange={(e) =>
                                setEditCaseDraft((d) => ({ ...d, priority: e.target.value as TestCase['priority'] }))
                              }
                              className="h-[28px] px-2 rounded border border-ui-border bg-ui-canvas text-[11.5px] text-ui-ink focus:outline-none"
                            >
                              <option value="low">Low</option>
                              <option value="medium">Medium</option>
                              <option value="high">High</option>
                              <option value="critical">Critical</option>
                            </select>
                            <select
                              value={editCaseDraft.requestId}
                              onChange={(e) => setEditCaseDraft((d) => ({ ...d, requestId: e.target.value }))}
                              className="h-[28px] px-2 rounded border border-ui-border bg-ui-canvas text-[11.5px] text-ui-ink focus:outline-none"
                            >
                              <option value="">(No linked endpoint)</option>
                              {targetRequests.map((req) => (
                                <option key={req.id} value={req.id}>
                                  {req.method} {req.name}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                            <input
                              type="text"
                              value={editCaseDraft.preconditions}
                              onChange={(e) => setEditCaseDraft((d) => ({ ...d, preconditions: e.target.value }))}
                              placeholder="Preconditions (optional)..."
                              className="h-[28px] px-2 rounded border border-ui-border bg-ui-canvas text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                            />
                            <input
                              type="text"
                              value={editCaseDraft.expectedResult}
                              onChange={(e) => setEditCaseDraft((d) => ({ ...d, expectedResult: e.target.value }))}
                              placeholder="Expected result..."
                              className="h-[28px] px-2 rounded border border-ui-border bg-ui-canvas text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                            />
                          </div>
                          <div className="flex justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setEditingCaseId(null)}
                              className="h-[26px] px-2.5 rounded border border-ui-border bg-ui-elevated text-[11px] text-ui-secondary hover:text-ui-ink cursor-pointer"
                            >
                              Cancel
                            </button>
                            <button
                              type="submit"
                              className="h-[26px] px-3 rounded bg-ui-accent hover:bg-ui-accent-hover text-white text-[11px] font-semibold cursor-pointer"
                            >
                              Save
                            </button>
                          </div>
                        </form>
                      );
                    }
                    return (
                      <div
                        key={tc.id}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-[6px] border border-ui-border bg-ui-surface"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold uppercase ${PRIORITY_BADGE[tc.priority]}`}>
                              {tc.priority}
                            </span>
                            <span className="text-[12.5px] font-medium text-ui-ink truncate">{tc.title}</span>
                          </div>
                          {(tc.preconditions || tc.expectedResult || linkedReq) && (
                            <div className="flex flex-wrap items-center gap-2 text-[11px] text-ui-secondary">
                              {linkedReq && (
                                <button
                                  type="button"
                                  onClick={() => onOpenRequest(linkedReq.id)}
                                  className="inline-flex items-center gap-1 font-mono text-ui-accent hover:underline cursor-pointer"
                                >
                                  {linkedReq.method} {linkedReq.name}
                                </button>
                              )}
                              {tc.preconditions && <span>· Pre: {tc.preconditions}</span>}
                              {tc.expectedResult && <span>· Expected: {tc.expectedResult}</span>}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            aria-label={`Edit test case ${tc.title}`}
                            onClick={() => {
                              setEditingCaseId(tc.id);
                              setEditCaseDraft({
                                title: tc.title,
                                priority: tc.priority,
                                requestId: tc.requestId ?? '',
                                preconditions: tc.preconditions ?? '',
                                expectedResult: tc.expectedResult ?? '',
                              });
                            }}
                            className="p-1 text-ui-muted hover:text-ui-ink cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Delete test case ${tc.title}`}
                            onClick={() => onChangeTestCases((prev) => prev.filter((item) => item.id !== tc.id))}
                            className="p-1 text-ui-muted hover:text-ui-danger cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {/* SUB-TAB 3: TEST RUNS (HISTORY & MANUAL TRIAGE) */}
        {subTab === 'runs' && (
          <div className="flex-1 min-h-0 flex overflow-hidden">
            {/* Run List */}
            <div className="w-[260px] border-r border-ui-border bg-ui-surface overflow-y-auto shrink-0">
              {testRuns.length === 0 ? (
                <div className="p-6 text-center text-[12px] text-ui-muted">
                  No saved Test Runs yet. Execute scenarios in the <strong className="text-ui-ink">Run &amp; Execute</strong> tab.
                </div>
              ) : (
                testRuns.map((run) => {
                  const sum = computeTestRunSummary(run.results);
                  const active = selectedRun?.id === run.id;
                  return (
                    <div
                      key={run.id}
                      onClick={() => setActiveRunId(run.id)}
                      className={`p-3 border-b border-ui-border cursor-pointer transition-colors ${
                        active ? 'bg-ui-elevated' : 'hover:bg-ui-elevated/50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] font-semibold text-ui-ink truncate">{run.name}</span>
                        <button
                          type="button"
                          aria-label={`Delete run ${run.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteTestRun(run.id);
                          }}
                          className="p-0.5 text-ui-muted hover:text-ui-danger cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                      <div className="mt-1 flex items-center justify-between text-[10.5px] font-mono text-ui-muted">
                        <span>{new Date(run.createdAt).toLocaleString()}</span>
                        <span className={sum.failed > 0 ? 'text-ui-danger' : 'text-ui-green'}>
                          {sum.passRate}%
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Selected Run Inspector */}
            <div className="flex-1 overflow-auto p-5 space-y-4">
              {!selectedRun ? (
                <div className="py-16 text-center text-[12px] text-ui-muted">
                  Select a Test Run on the left to inspect results and update manual statuses/notes.
                </div>
              ) : (
                <>
                  <div className="p-3.5 rounded-[8px] bg-ui-surface border border-ui-border space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-[14px] font-semibold text-ui-ink">{selectedRun.name}</h3>
                        <p className="text-[11px] text-ui-secondary">
                          Env: {selectedRun.environmentName} · {new Date(selectedRun.createdAt).toLocaleString()}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            const cloned: TestRun = {
                              ...selectedRun,
                              id: uid('run'),
                              name: `${selectedRun.name} (Regression)`,
                              createdAt: new Date().toISOString(),
                              results: selectedRun.results.map((item) => ({
                                ...item,
                                id: uid('rres'),
                                status: 'untested',
                                error: undefined,
                                comment: undefined,
                              })),
                            };
                            onAddTestRun(cloned);
                            setActiveRunId(cloned.id);
                          }}
                          title="Clone this Test Run for regression testing"
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11px] text-ui-ink cursor-pointer"
                        >
                          <Copy className="w-3.5 h-3.5" />
                          Clone Run
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            downloadFile(
                              buildQaReportMarkdown(selectedRun, computeTestRunSummary(selectedRun.results)),
                              `qa-report-${selectedRun.id}.md`,
                              'text/markdown;charset=utf-8'
                            )
                          }
                          title="Export redacted Markdown QA report"
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11px] text-ui-ink cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                          Export MD
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            downloadFile(
                              buildQaReportHtml(selectedRun, computeTestRunSummary(selectedRun.results)),
                              `qa-report-${selectedRun.id}.html`,
                              'text/html;charset=utf-8'
                            )
                          }
                          title="Export redacted HTML QA report"
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[4px] border border-ui-accent/40 bg-ui-accent/15 hover:bg-ui-accent/25 text-[11px] text-ui-accent font-medium cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                          Export HTML
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            downloadFile(
                              exportTestRunCsv(selectedRun),
                              `test-run-${selectedRun.id}.csv`,
                              'text/csv;charset=utf-8'
                            )
                          }
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11px] text-ui-ink cursor-pointer"
                        >
                          <FileSpreadsheet className="w-3.5 h-3.5" />
                          Export CSV
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            downloadFile(
                              JSON.stringify(selectedRun, null, 2),
                              `test-run-${selectedRun.id}.json`,
                              'application/json'
                            )
                          }
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11px] text-ui-ink cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                          Export JSON
                        </button>
                      </div>
                    </div>
                    {renderProgressBar(selectedRunSummary)}
                  </div>

                  {/* Filters */}
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={runStatusFilter}
                      onChange={(e) => setRunStatusFilter(e.target.value as 'all' | TestStatus)}
                      className="h-[28px] px-2 rounded border border-ui-border bg-ui-surface text-[11.5px] text-ui-ink"
                    >
                      <option value="all">All Statuses</option>
                      <option value="passed">Passed</option>
                      <option value="failed">Failed</option>
                      <option value="blocked">Blocked</option>
                      <option value="retest">Retest</option>
                      <option value="untested">Untested</option>
                    </select>
                    {selectedRunRoles.length > 0 && (
                      <select
                        value={runRoleFilter}
                        onChange={(e) => setRunRoleFilter(e.target.value)}
                        className="h-[28px] px-2 rounded border border-ui-border bg-ui-surface text-[11.5px] text-ui-ink"
                      >
                        <option value="all">All Roles</option>
                        {selectedRunRoles.map((role) => (
                          <option key={role} value={role}>
                            Role: {role}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  <div className="space-y-2">
                    {filteredRunResults.map((item) => (
                      <div
                        key={item.id}
                        className="p-3 rounded-[6px] border border-ui-border bg-ui-surface space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <MethodBadge method={item.method} compact />
                            <span className="text-[12.5px] font-medium text-ui-ink truncate">{item.requestName}</span>
                            {item.scenarioName && (
                              <span className="rounded border border-ui-accent/35 bg-ui-accent/10 px-1.5 py-0.5 text-[10.5px] text-ui-accent">
                                {item.scenarioName}
                                {item.role ? ` (${item.role})` : ''}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2">
                            {item.httpStatus !== null && (
                              <span className="font-mono text-[11px] text-ui-secondary">
                                HTTP {item.httpStatus} · {item.durationMs} ms · {formatBytes(item.sizeBytes)}
                              </span>
                            )}
                            <select
                              aria-label={`Status for ${item.requestName}`}
                              value={item.status}
                              onChange={(e) => {
                                const nextStatus = e.target.value as TestStatus;
                                onUpdateTestRun({
                                  ...selectedRun,
                                  results: selectedRun.results.map((r) =>
                                    r.id === item.id ? { ...r, status: nextStatus } : r
                                  ),
                                });
                              }}
                              className={`h-[26px] px-2 rounded border text-[11px] font-semibold ${STATUS_BADGE[item.status].cls}`}
                            >
                              <option value="passed">Passed</option>
                              <option value="failed">Failed</option>
                              <option value="blocked">Blocked</option>
                              <option value="retest">Retest</option>
                              <option value="untested">Untested</option>
                            </select>
                          </div>
                        </div>

                        <div
                          onPaste={(e: ClipboardEvent<HTMLDivElement>) => {
                            const files = extractClipboardImages(e.clipboardData);
                            if (files.length > 0) {
                              e.preventDefault();
                              void compressFilesList(files).then((imgs) => {
                                if (!imgs.length) return;
                                onUpdateTestRun({
                                  ...selectedRun,
                                  results: selectedRun.results.map((r) =>
                                    r.id === item.id
                                      ? { ...r, evidenceImages: upsertScenarioEvidenceImages(r.evidenceImages, imgs) }
                                      : r
                                  ),
                                });
                              });
                            }
                          }}
                          className="space-y-2"
                        >
                          <input
                            type="text"
                            value={item.comment ?? ''}
                            placeholder="Add tester note / comment (or Ctrl+V to paste image)..."
                            onChange={(e) => {
                              const comment = e.target.value;
                              onUpdateTestRun({
                                ...selectedRun,
                                results: selectedRun.results.map((r) =>
                                  r.id === item.id ? { ...r, comment } : r
                                ),
                              });
                            }}
                            className="w-full h-[26px] px-2 rounded border border-ui-border bg-ui-canvas text-[11.5px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                          />
                          {renderEvidenceStrip(
                            item.evidenceImages,
                            (files, stage) =>
                              void compressFilesList(files, stage).then((imgs) => {
                                if (!imgs.length) return;
                                onUpdateTestRun({
                                  ...selectedRun,
                                  results: selectedRun.results.map((r) =>
                                    r.id === item.id
                                      ? { ...r, evidenceImages: upsertScenarioEvidenceImages(r.evidenceImages, imgs) }
                                      : r
                                  ),
                                });
                              }),
                            (imgId) => {
                              onUpdateTestRun({
                                ...selectedRun,
                                results: selectedRun.results.map((r) =>
                                  r.id === item.id
                                    ? { ...r, evidenceImages: (r.evidenceImages ?? []).filter((img) => img.id !== imgId) }
                                    : r
                                ),
                              });
                            },
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </main>

      <dialog
        ref={previewDialog}
        aria-label="Preview screenshot"
        onClose={() => {
          setPreviewImage(null);
          setPreviewPair(null);
        }}
        onClick={(e) => {
          if (e.target === previewDialog.current) closeImagePreview();
        }}
        className="m-auto max-h-[92dvh] max-w-[92vw] rounded-lg border border-ui-border bg-ui-surface p-3 text-ui-ink ide-shadow backdrop:bg-black/75"
      >
        {previewImage && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-4">
              <span className="text-[12px] font-medium truncate max-w-[60vw]">
                {previewPair ? 'Before vs After Comparison' : `${previewImage.stage ? `[${previewImage.stage.toUpperCase()}] ` : ''}${previewImage.name}`}
              </span>
              <div className="flex items-center gap-2 shrink-0">
                {previewPair?.before && previewPair?.after && !isVideoEvidence(previewPair.before) && !isVideoEvidence(previewPair.after) && (
                  <div className="inline-flex items-center rounded border border-ui-border bg-ui-elevated overflow-hidden text-[11px]">
                    <button
                      type="button"
                      onClick={() => setCompareMode('side-by-side')}
                      className={`px-2 py-1 cursor-pointer ${
                        compareMode === 'side-by-side'
                          ? 'bg-ui-accent text-white font-medium'
                          : 'text-ui-secondary hover:text-ui-ink hover:bg-ui-hover'
                      }`}
                    >
                      Side-by-Side
                    </button>
                    <button
                      type="button"
                      onClick={() => setCompareMode('slider')}
                      className={`px-2 py-1 cursor-pointer ${
                        compareMode === 'slider'
                          ? 'bg-ui-accent text-white font-medium'
                          : 'text-ui-secondary hover:text-ui-ink hover:bg-ui-hover'
                      }`}
                    >
                      Overlay Slider
                    </button>
                  </div>
                )}
                <a
                  href={previewImage.dataUrl}
                  download={previewImage.name}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11px] text-ui-ink"
                >
                  <Download className="w-3 h-3" />
                  Download
                </a>
                <button
                  type="button"
                  disabled={driveShareBusy}
                  onClick={() => void handleCopyDriveLink()}
                  title="Upload to Google Drive (PostDove Evidence) & copy shareable link"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-ui-accent/40 bg-ui-accent/15 hover:bg-ui-accent/25 disabled:opacity-50 text-[11px] font-medium text-ui-accent cursor-pointer"
                >
                  {driveShareBusy ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : copiedDriveLink ? (
                    <Check className="w-3 h-3 text-ui-green" />
                  ) : (
                    <Copy className="w-3 h-3" />
                  )}
                  {driveShareBusy ? 'Uploading...' : copiedDriveLink ? 'Copied Drive Link!' : 'Copy Drive Link'}
                </button>
                <button
                  type="button"
                  onClick={closeImagePreview}
                  aria-label="Close preview"
                  className="p-1 rounded hover:bg-ui-hover text-ui-secondary hover:text-ui-ink cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            {hydratingPreview && !previewImage.dataUrl ? (
              <div className="h-[240px] min-w-[360px] flex flex-col items-center justify-center gap-2 text-[12px] text-ui-secondary">
                <Loader2 className="w-6 h-6 animate-spin text-ui-accent" />
                <span>Loading media from Google Drive...</span>
              </div>
            ) : previewPair?.before && previewPair?.after && compareMode === 'slider' && !isVideoEvidence(previewPair.before) && !isVideoEvidence(previewPair.after) ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px] font-semibold uppercase">
                  <span className="text-ui-amber">Before · {previewPair.before.name}</span>
                  <span className="font-mono text-ui-muted">{sliderPos}%</span>
                  <span className="text-ui-green">After · {previewPair.after.name}</span>
                </div>
                <div className="relative mx-auto max-h-[68dvh] max-w-[86vw] overflow-hidden rounded border border-ui-border bg-black/30 select-none">
                  <img
                    src={previewPair.after.dataUrl}
                    alt={previewPair.after.name}
                    draggable={false}
                    className="block max-h-[68dvh] w-full object-contain"
                  />
                  <div
                    className="absolute inset-0 overflow-hidden pointer-events-none"
                    style={{ clipPath: `inset(0 ${100 - sliderPos}% 0 0)` }}
                  >
                    <img
                      src={previewPair.before.dataUrl}
                      alt={previewPair.before.name}
                      draggable={false}
                      className="block h-full w-full object-contain"
                    />
                  </div>
                  <div
                    aria-hidden="true"
                    className="absolute inset-y-0 w-[2px] bg-ui-accent pointer-events-none"
                    style={{ left: `${sliderPos}%` }}
                  />
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={sliderPos}
                    onChange={(e) => setSliderPos(Number(e.target.value))}
                    aria-label="Before vs After comparison slider"
                    className="absolute inset-0 h-full w-full opacity-0 cursor-ew-resize"
                  />
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={sliderPos}
                  onChange={(e) => setSliderPos(Number(e.target.value))}
                  className="w-full accent-[var(--color-ui-accent)]"
                />
              </div>
            ) : previewPair?.before && previewPair?.after ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {isVideoEvidence(previewPair.before) ? (
                  <div className="space-y-1">
                    <div className="text-[11px] font-semibold uppercase text-ui-amber">
                      Before · {previewPair.before.name}
                    </div>
                    <video
                      src={previewPair.before.dataUrl}
                      controls
                      autoPlay
                      muted
                      loop
                      playsInline
                      className="max-h-[70dvh] w-full object-contain rounded border border-ui-amber/40 bg-black"
                    />
                    {previewPair.before.caption && (
                      <p className="text-[11.5px] text-ui-secondary bg-ui-canvas px-2.5 py-1.5 rounded border border-ui-border">
                        {previewPair.before.caption}
                      </p>
                    )}
                  </div>
                ) : (
                  <ZoomableImagePane
                    key={`before-${previewPair.before.id}`}
                    src={previewPair.before.dataUrl}
                    alt={previewPair.before.name}
                    label={`Before · ${previewPair.before.name}`}
                    labelClass="text-ui-amber"
                    borderClass="border-ui-amber/40"
                    maxHeightClass="max-h-[68dvh]"
                    caption={previewPair.before.caption}
                  />
                )}
                {isVideoEvidence(previewPair.after) ? (
                  <div className="space-y-1">
                    <div className="text-[11px] font-semibold uppercase text-ui-green">
                      After · {previewPair.after.name}
                    </div>
                    <video
                      src={previewPair.after.dataUrl}
                      controls
                      autoPlay
                      muted
                      loop
                      playsInline
                      className="max-h-[70dvh] w-full object-contain rounded border border-ui-green/40 bg-black"
                    />
                    {previewPair.after.caption && (
                      <p className="text-[11.5px] text-ui-secondary bg-ui-canvas px-2.5 py-1.5 rounded border border-ui-border">
                        {previewPair.after.caption}
                      </p>
                    )}
                  </div>
                ) : (
                  <ZoomableImagePane
                    key={`after-${previewPair.after.id}`}
                    src={previewPair.after.dataUrl}
                    alt={previewPair.after.name}
                    label={`After · ${previewPair.after.name}`}
                    labelClass="text-ui-green"
                    borderClass="border-ui-green/40"
                    maxHeightClass="max-h-[68dvh]"
                    caption={previewPair.after.caption}
                  />
                )}
              </div>
            ) : (
              <div className="space-y-1.5">
                {isVideoEvidence(previewImage) ? (
                  <>
                    <video
                      src={previewImage.dataUrl}
                      controls
                      autoPlay
                      playsInline
                      className="max-h-[76dvh] max-w-[86vw] object-contain rounded border border-ui-border bg-black"
                    />
                    {previewImage.caption && (
                      <p className="text-[12px] text-ui-secondary bg-ui-canvas px-3 py-1.5 rounded border border-ui-border">
                        {previewImage.caption}
                      </p>
                    )}
                  </>
                ) : (
                  <ZoomableImagePane
                    key={`single-${previewImage.id}`}
                    src={previewImage.dataUrl}
                    alt={previewImage.name}
                    borderClass="border-ui-border"
                    maxHeightClass="max-h-[74dvh]"
                    maxWidthClass="max-w-[86vw]"
                    caption={previewImage.caption}
                  />
                )}
              </div>
            )}
          </div>
        )}
      </dialog>
    </div>
  );
}
