import { type OperationResult } from './OperationResultDialog';
import { executeDesktop } from '../main';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  Folder,
  Loader2,
  Play,
  RotateCcw,
  XCircle,
  Square,
} from 'lucide-react';
import type { ApiEnvironment, ApiRequest, AssertionResult, CollectionFolder, RunnerExecutionItem } from '../types/api';
import { environmentForRequest, evaluateAssertions, formatBytes, resolveRequestPayload, uid } from '../utils/httpUtils';
import { DEFAULT_POST_REQUEST_SCRIPT, DEFAULT_PRE_REQUEST_SCRIPT, runRequestScript } from '../utils/requestScript';
import { folderAncestors } from '../utils/folderTree';
import { computeLatencyStats } from '../utils/benchmark';
import { getStatusColorClasses, MethodBadge } from './MethodBadge';
interface TestRunnerViewProps {
  folders: CollectionFolder[];
  requests: ApiRequest[];
  activeEnv: ApiEnvironment | undefined;
  reportResult: (result: OperationResult) => void;
  onOpenRequest: (requestId: string) => void;
}
export function TestRunnerView({ folders, requests, activeEnv, reportResult, onOpenRequest }: TestRunnerViewProps) {
  const [selectedFolderId, setSelectedFolderId] = useState<string>(folders[0]?.id || '');
  const [delayMs, setDelayMs] = useState<number>(100);
  const [iterations, setIterations] = useState<number>(1);
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<RunnerExecutionItem[]>([]);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [progressIndex, setProgressIndex] = useState<number>(0);
  const folderById = useMemo(() => new Map(folders.map((folder) => [folder.id, folder])), [folders]);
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
  const targetRequests = requestsByFolder.get(selectedFolderId) ?? [];
  const summary = useMemo(() => {
    const total = results.length;
    const passedAssertions = results.reduce((acc, r) => acc + r.passedCount, 0);
    const failedAssertions = results.reduce((acc, r) => acc + r.failedCount, 0);
    const latency = computeLatencyStats(
      results.map((r) => r.durationMs),
      results.map((r) => r.status),
    );
    return { total, passedAssertions, failedAssertions, avgLatency: latency.avgMs, latency };
  }, [results]);
  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  // Stop between requests when asked, or when the Runner screen is left.
  const stopRequested = useRef(false);
  useEffect(() => () => {
    stopRequested.current = true;
  }, []);
  const handleRunCollection = async () => {
    if (running || targetRequests.length === 0) return;
    stopRequested.current = false;
    setRunning(true);
    setResults([]);
    setProgressIndex(0);
    setExpandedIds(new Set());
    const collected: RunnerExecutionItem[] = [];
    let runnerEnv = activeEnv ? { ...activeEnv, variables: [...activeEnv.variables] } : undefined;
    const runnerCollectionVars = new Map<string, ApiEnvironment['variables']>();
    const totalRuns = Math.max(1, Math.min(50, Math.floor(iterations) || 1));
    const totalSteps = targetRequests.length * totalRuns;
    let stepIndex = 0;
    for (let iter = 0; iter < totalRuns; iter++) {
      if (stopRequested.current) break;
      for (let i = 0; i < targetRequests.length; i++) {
        if (stopRequested.current) break;
        let req = targetRequests[i];
        const rootFolder = folderAncestors(req.folderId, folderById)[0]?.id ?? req.folderId;
        if (req.collectionProfile && runnerCollectionVars.has(rootFolder)) {
          req = { ...req, desktopVariables: runnerCollectionVars.get(rootFolder) };
        }
        stepIndex += 1;
        setProgressIndex(stepIndex);
        try {
        const mergeChanges = (changes: Map<string, string>) => {
          if (!changes.size) return;
          if (req.collectionProfile) {
            const vars = [...(req.desktopVariables ?? [])];
            for (const [key, value] of changes) {
              if (!key.trim()) continue;
              const idx = vars.findIndex((v) => v.key === key && v.enabled);
              if (idx >= 0) vars[idx] = { ...vars[idx], currentValue: value };
              else
                vars.push({
                  id: uid('var'),
                  key,
                  initialValue: '',
                  currentValue: value,
                  enabled: true,
                  isSecret: false,
                });
            }
            req = { ...req, desktopVariables: vars };
            runnerCollectionVars.set(rootFolder, vars);
          } else if (runnerEnv) {
            const vars = [...runnerEnv.variables];
            for (const [key, value] of changes) {
              if (!key.trim()) continue;
              const idx = vars.findIndex((v) => v.key === key && v.enabled);
              if (idx >= 0) vars[idx] = { ...vars[idx], currentValue: value };
              else
                vars.push({
                  id: uid('var'),
                  key,
                  initialValue: '',
                  currentValue: value,
                  enabled: true,
                  isSecret: false,
                });
            }
            runnerEnv = { ...runnerEnv, variables: vars };
          }
        };
        const preScript = req.preRequestScript === undefined ? DEFAULT_PRE_REQUEST_SCRIPT : req.preRequestScript;
        const scriptHttpBridge = async (httpReq: Parameters<typeof executeDesktop>[0]) => {
          const res = await executeDesktop(httpReq);
          return {
            status: res.data.status,
            statusText: res.data.statusText,
            headers: res.data.headers,
            body: res.data.body,
            error: res.data.error,
          };
        };
        const preRes = await runRequestScript(preScript, environmentForRequest(req, runnerEnv), undefined, {
          hasScope: Boolean(req.collectionProfile || runnerEnv),
          onHttpRequest: scriptHttpBridge,
        });
        mergeChanges(preRes.changes);
        const resolved = resolveRequestPayload(req, runnerEnv);
        const { ok, data } = await executeDesktop(resolved);
        // pm.test / pw.assert failures count as failed checks, like in Postman.
        const scriptResults: AssertionResult[] = [];
        if (ok && !data.error) {
          const postScript = req.postRequestScript === undefined ? DEFAULT_POST_REQUEST_SCRIPT : req.postRequestScript;
          // A broken post-request script is logged; the response still counts.
          try {
            const postRes = await runRequestScript(
              postScript,
              environmentForRequest(req, runnerEnv),
              { body: data.body ?? '', status: data.status, headers: data.headers ?? {} },
              { hasScope: Boolean(req.collectionProfile || runnerEnv), onHttpRequest: scriptHttpBridge },
            );
            mergeChanges(postRes.changes);
            for (const line of postRes.logs) {
              const match = /^\[(PASS|FAIL)\] (.*)$/.exec(line);
              if (!match) continue;
              const [name, ...detail] = match[2].split(': ');
              scriptResults.push({
                ruleId: uid('script'),
                label: `Script test: ${name}`,
                passed: match[1] === 'PASS',
                actual: match[1] === 'PASS' ? 'passed' : detail.join(': ') || 'failed',
                expected: 'passes',
              });
            }
          } catch (scriptError) {
            scriptResults.push({
              ruleId: uid('script'),
              label: 'Post-request script',
              passed: false,
              actual: scriptError instanceof Error ? scriptError.message : String(scriptError),
              expected: 'runs without errors',
            });
          }
        }
        if (!ok || data.error) {
          collected.push({
            requestId: req.id,
            requestName: req.name,
            method: req.method,
            resolvedUrl: resolved.url,
            status: null,
            statusText: 'Error',
            durationMs: data.durationMs || 0,
            sizeBytes: 0,
            passedCount: 0,
            failedCount: req.assertions.filter((a) => a.enabled).length || 1,
            assertionResults: [],
            error: data.error || 'Proxy execution failed',
          });
        } else {
          const assertionResults = [
            ...evaluateAssertions(req.assertions, data.status, data.durationMs, data.headers || {}, data.body || ''),
            ...scriptResults,
          ];
          const passedCount = assertionResults.filter((a) => a.passed).length;
          const failedCount = assertionResults.length - passedCount;
          collected.push({
            requestId: req.id,
            requestName: req.name,
            method: req.method,
            resolvedUrl: data.finalUrl || resolved.url,
            status: data.status,
            statusText: data.statusText || 'OK',
            durationMs: data.durationMs || 0,
            sizeBytes: data.sizeBytes || 0,
            passedCount,
            failedCount,
            assertionResults,
          });
        }
      } catch (err) {
        collected.push({
          requestId: req.id,
          requestName: req.name,
          method: req.method,
          resolvedUrl: req.url,
          status: null,
          statusText: 'Network Error',
          durationMs: 0,
          sizeBytes: 0,
          passedCount: 0,
          failedCount: 1,
          assertionResults: [],
          error: err instanceof Error ? err.message : 'Network failure',
        });
      }
      setResults([...collected]);
      if (delayMs > 0 && stepIndex < totalSteps) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      }
    }
    setRunning(false);
  };
  const handleExportReport = () => {
    const folder = folders.find((f) => f.id === selectedFolderId);
    const payload = {
      collection: folder?.name || selectedFolderId,
      environment: activeEnv?.name || 'None',
      executedAt: new Date().toISOString(),
      summary,
      results,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `test-run-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="flex h-full min-h-0 bg-ui-canvas">
      {' '}
      {/* Left Configuration Panel */}{' '}
      <aside className="w-[290px] bg-ui-surface border-r border-ui-border flex flex-col shrink-0">
        {' '}
        <div className="px-3.5 h-[42px] flex items-center border-b border-ui-border">
          {' '}
          <h2 className="text-[13px] font-semibold text-ui-ink">Collection Runner</h2>{' '}
        </div>{' '}
        <div className="px-3.5 pt-3 pb-1.5 text-[11px] font-semibold uppercase tracking-[0.04em] text-ui-muted">
          Collection or folder
        </div>
        <div className="px-2.5 pb-3 flex-1 min-h-0 overflow-y-auto">
          <div>
            <div className="space-y-0.5">
              {' '}
              {folders.map((f) => {
                const count = requestsByFolder.get(f.id)?.length ?? 0;
                const active = f.id === selectedFolderId;
                const path = [...folderAncestors(f.id, folderById), f].map((folder) => folder.name).join(' / ');
                return (
                  <button
                    key={f.id}
                    type="button"
                    disabled={running}
                    onClick={() => {
                      setSelectedFolderId(f.id);
                      setResults([]);
                    }}
                    aria-pressed={active}
                    className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[6px] text-left transition-colors cursor-pointer ${active ? 'bg-ui-accent/10 text-ui-ink ring-1 ring-inset ring-ui-accent/40' : 'text-ui-secondary hover:text-ui-ink hover:bg-ui-elevated'}`}
                  >
                    {' '}
                    <span className="inline-flex items-center gap-2 min-w-0">
                      {' '}
                      <Folder className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-ui-accent' : 'text-ui-muted'}`} />{' '}
                      <span title={path} className="text-[12px] font-medium truncate">
                        {path}
                      </span>{' '}
                    </span>{' '}
                    <span className="font-mono text-[11px] text-ui-muted tabular-nums shrink-0"> {count} </span>{' '}
                  </button>
                );
              })}{' '}
            </div>
          </div>
        </div>
        {/* Run settings stay pinned under the list, so Run is always reachable. */}
        <div className="shrink-0 border-t border-ui-border bg-ui-surface p-3.5 space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="runner-iterations" className="block text-[11px] font-semibold text-ui-secondary">
              Benchmark Iterations (1–50)
            </label>
            <input
              id="runner-iterations"
              type="number"
              min={1}
              max={50}
              step={1}
              disabled={running}
              value={iterations}
              onChange={(e) => setIterations(Math.max(1, Math.min(50, Math.floor(Number(e.target.value)) || 1)))}
              className="w-full h-[32px] px-2.5 bg-ui-canvas border border-ui-border rounded-[4px] font-mono text-[12px] text-ui-ink tabular-nums focus:outline-none focus:border-ui-accent disabled:opacity-50"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="runner-delay" className="block text-[11px] font-semibold text-ui-secondary">
              Inter-Request Delay (ms)
            </label>
            <input
              id="runner-delay"
              type="number"
              min={0}
              max={5000}
              step={50}
              value={delayMs}
              onChange={(e) => setDelayMs(Math.max(0, Number(e.target.value) || 0))}
              className="w-full h-[32px] px-2.5 bg-ui-canvas border border-ui-border rounded-[4px] font-mono text-[12px] text-ui-ink tabular-nums focus:outline-none focus:border-ui-accent"
            />{' '}
          </div>{' '}
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="inline-flex items-center gap-1.5 min-w-0 text-ui-secondary">
              <span className="w-1.5 h-1.5 rounded-full bg-ui-green shrink-0" aria-hidden="true" />
              <span className="truncate" title="Active environment">{activeEnv?.name || 'No environment'}</span>
            </span>
            <span className="font-mono text-ui-muted tabular-nums shrink-0">
              {targetRequests.length} req · {targetRequests.reduce((acc, r) => acc + r.assertions.filter((a) => a.enabled).length, 0)} checks
            </span>
          </div>
          <div className="flex gap-2">
          <button
            type="button"
            disabled={running || targetRequests.length === 0}
            onClick={handleRunCollection}
            className="ide-cta flex-1 min-w-0 h-[36px] inline-flex items-center justify-center gap-2 bg-ui-accent hover:bg-ui-accent-hover disabled:opacity-50 disabled:cursor-not-allowed text-white text-[13px] font-semibold rounded-[8px] transition-colors cursor-pointer"
          >
            {' '}
            {running ? (
              <>
                {' '}
                <Loader2 className="w-4 h-4 animate-spin" /> Running ({progressIndex}/{targetRequests.length * Math.max(1, Math.min(50, Math.floor(iterations) || 1))})...{' '}
              </>
            ) : (
              <>
                {' '}
                <Play className="w-3.5 h-3.5 fill-current" /> {iterations > 1 ? `Benchmark (${iterations}x)` : 'Run Collection'}{' '}
              </>
            )}{' '}
          </button>
          {running && (
            <button
              type="button"
              onClick={() => {
                stopRequested.current = true;
              }}
              title="Stop after the request in progress"
              className="h-[36px] px-3 inline-flex items-center gap-1.5 rounded-[8px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[12px] font-semibold text-ui-ink cursor-pointer"
            >
              <Square className="w-3 h-3 fill-current" /> Stop
            </button>
          )}
          </div>
        </div>{' '}
      </aside>{' '}
      {/* Right Execution Results */}{' '}
      <main className="flex-1 min-w-0 flex flex-col overflow-hidden">
        {' '}
        {/* Top Action Bar */}{' '}
        <div className="flex items-center justify-between px-5 h-[42px] bg-ui-surface border-b border-ui-border shrink-0">
          {' '}
          <div className="flex items-center gap-2 text-[12px]">
            {' '}
            <span className="font-semibold text-ui-ink">Execution Report</span> <span className="text-ui-muted">·</span>{' '}
            <span className="text-ui-secondary"> {folders.find((f) => f.id === selectedFolderId)?.name} </span>{' '}
          </div>{' '}
          {results.length > 0 && (
            <div className="flex items-center gap-2">
              {' '}
              <button
                type="button"
                onClick={() => setResults([])}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-ui-elevated hover:bg-ui-hover border border-ui-border rounded-[4px] text-[11px] font-medium text-ui-secondary hover:text-ui-ink cursor-pointer"
              >
                {' '}
                <RotateCcw className="w-3 h-3" /> Reset{' '}
              </button>{' '}
              <button
                type="button"
                onClick={handleExportReport}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-ui-elevated hover:bg-ui-hover border border-ui-border rounded-[4px] text-[11px] font-medium text-ui-ink cursor-pointer"
              >
                {' '}
                <Download className="w-3 h-3" /> Export JSON{' '}
              </button>{' '}
            </div>
          )}{' '}
        </div>{' '}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {' '}
          {/* Summary Cards */}{' '}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {' '}
            <div className="p-3 rounded-[8px] bg-ui-surface border border-ui-border">
              {' '}
              <div className="text-[11px] font-medium text-ui-secondary">Endpoints Executed</div>{' '}
              <div className="mt-1 font-mono text-[20px] font-semibold text-ui-ink tabular-nums">
                {' '}
                {summary.total}{' '}
                <span className="text-[12px] text-ui-muted font-normal"> / {targetRequests.length * Math.max(1, Math.min(50, Math.floor(iterations) || 1))} </span>{' '}
              </div>{' '}
            </div>{' '}
            <div className="p-3 rounded-[8px] bg-ui-surface border border-ui-border">
              {' '}
              <div className="text-[11px] font-medium text-ui-secondary">Assertions Passed</div>{' '}
              <div className="mt-1 font-mono text-[20px] font-semibold text-ui-green tabular-nums">
                {' '}
                {summary.passedAssertions}{' '}
              </div>{' '}
            </div>{' '}
            <div className="p-3 rounded-[8px] bg-ui-surface border border-ui-border">
              {' '}
              <div className="text-[11px] font-medium text-ui-secondary">Assertions Failed</div>{' '}
              <div
                className={`mt-1 font-mono text-[20px] font-semibold tabular-nums ${summary.failedAssertions > 0 ? 'text-ui-danger' : 'text-ui-secondary'}`}
              >
                {' '}
                {summary.failedAssertions}{' '}
              </div>{' '}
            </div>{' '}
            <div className="p-3 rounded-[8px] bg-ui-surface border border-ui-border">
              {' '}
              <div className="text-[11px] font-medium text-ui-secondary">Avg Response Time</div>{' '}
              <div className="mt-1 font-mono text-[20px] font-semibold text-ui-ink tabular-nums">
                {' '}
                {summary.avgLatency} <span className="text-[12px] text-ui-muted font-normal">ms</span>{' '}
              </div>{' '}
            </div>{' '}
          </div>{' '}
          {results.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 p-3 rounded-[8px] bg-ui-surface border border-ui-border font-mono text-[11px]">
              <div>
                <div className="text-[10px] font-sans uppercase text-ui-muted">Min</div>
                <div className="text-ui-ink font-semibold tabular-nums">{summary.latency.minMs} ms</div>
              </div>
              <div>
                <div className="text-[10px] font-sans uppercase text-ui-muted">Avg</div>
                <div className="text-ui-ink font-semibold tabular-nums">{summary.latency.avgMs} ms</div>
              </div>
              <div>
                <div className="text-[10px] font-sans uppercase text-ui-muted">p50</div>
                <div className="text-ui-ink font-semibold tabular-nums">{summary.latency.p50Ms} ms</div>
              </div>
              <div>
                <div className="text-[10px] font-sans uppercase text-ui-muted">p95</div>
                <div className="text-ui-amber font-semibold tabular-nums">{summary.latency.p95Ms} ms</div>
              </div>
              <div>
                <div className="text-[10px] font-sans uppercase text-ui-muted">Max</div>
                <div className="text-ui-ink font-semibold tabular-nums">{summary.latency.maxMs} ms</div>
              </div>
              <div>
                <div className="text-[10px] font-sans uppercase text-ui-muted">Error Rate</div>
                <div className={`font-semibold tabular-nums ${summary.latency.errorCount > 0 ? 'text-ui-danger' : 'text-ui-green'}`}>
                  {summary.latency.errorRate}%
                </div>
              </div>
            </div>
          )}
          {/* Progress bar when running */}{' '}
          {running && (
            <div className="w-full h-1 bg-ui-elevated rounded-full overflow-hidden">
              {' '}
              <div
                className="h-full bg-ui-accent transition-all duration-150"
                style={{ width: `${Math.round((progressIndex / Math.max(1, targetRequests.length)) * 100)}%` }}
              />{' '}
            </div>
          )}{' '}
          {/* Results List */}{' '}
          {results.length === 0 && !running ? (
            <div className="p-10 rounded-[8px] border border-dashed border-ui-border bg-ui-surface/40 text-center space-y-2">
              {' '}
              <p className="text-[13px] font-semibold text-ui-ink">
                {' '}
                Ready to execute {targetRequests.length} endpoints{' '}
              </p>{' '}
              <p className="text-[12px] text-ui-secondary max-w-md mx-auto">
                {' '}
                Each endpoint in the selected collection will run sequentially against{' '}
                <span className="font-mono text-ui-ink">{activeEnv?.name}</span> and verify all configured status,
                latency, header, and JSONPath assertions.{' '}
              </p>{' '}
            </div>
          ) : (
            <div className="border border-ui-border rounded-[6px] overflow-hidden bg-ui-surface">
              {' '}
              {results.map((item) => {
                const isExpanded = expandedIds.has(item.requestId);
                const statusStyle = item.status
                  ? getStatusColorClasses(item.status)
                  : { text: 'text-ui-danger', bg: 'bg-ui-danger/12' };
                const allPassed = item.failedCount === 0 && !item.error;
                return (
                  <div key={item.requestId} className="border-b last:border-b-0 border-ui-border">
                    {' '}
                    <div
                      onClick={() => toggleExpand(item.requestId)}
                      className="flex items-center gap-3 px-3.5 py-2.5 hover:bg-ui-elevated cursor-pointer transition-colors"
                    >
                      {' '}
                      <span className="text-ui-muted shrink-0">
                        {' '}
                        {isExpanded ? (
                          <ChevronDown className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" />
                        )}{' '}
                      </span>{' '}
                      {allPassed ? (
                        <CheckCircle2 className="w-4 h-4 text-ui-green shrink-0" />
                      ) : (
                        <XCircle className="w-4 h-4 text-ui-danger shrink-0" />
                      )}{' '}
                      <MethodBadge method={item.method} compact />{' '}
                      <div className="min-w-0 flex-1">
                        {' '}
                        <div className="text-[12px] font-medium text-ui-ink truncate"> {item.requestName} </div>{' '}
                        <div className="font-mono text-[11px] text-ui-muted truncate"> {item.resolvedUrl} </div>{' '}
                      </div>{' '}
                      <span
                        className={`font-mono text-[11px] font-semibold px-1.5 py-0.5 rounded-[4px] tabular-nums shrink-0 ${statusStyle.bg} ${statusStyle.text}`}
                      >
                        {' '}
                        {item.status ? `${item.status} ${item.statusText}` : item.statusText}{' '}
                      </span>{' '}
                      <span className="font-mono text-[11px] text-ui-secondary tabular-nums w-[62px] text-right shrink-0">
                        {' '}
                        {item.durationMs} ms{' '}
                      </span>{' '}
                      <span className="font-mono text-[11px] text-ui-muted tabular-nums w-[68px] text-right shrink-0">
                        {' '}
                        {formatBytes(item.sizeBytes)}{' '}
                      </span>{' '}
                      <span className="font-mono text-[11px] tabular-nums w-[54px] text-right shrink-0">
                        {' '}
                        <span className="text-ui-green">{item.passedCount}</span>{' '}
                        <span className="text-ui-muted">/</span>{' '}
                        <span className={item.failedCount > 0 ? 'text-ui-danger' : 'text-ui-secondary'}>
                          {' '}
                          {item.passedCount + item.failedCount}{' '}
                        </span>{' '}
                      </span>{' '}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenRequest(item.requestId);
                        }}
                        title="Open in Workbench"
                        className="p-1 rounded-[4px] text-ui-muted hover:text-ui-ink hover:bg-ui-border cursor-pointer shrink-0"
                      >
                        {' '}
                        <ExternalLink className="w-3.5 h-3.5" />{' '}
                      </button>{' '}
                    </div>{' '}
                    {isExpanded && (
                      <div className="px-10 py-2.5 bg-ui-canvas border-t border-ui-border space-y-1.5">
                        {' '}
                        {item.error && <div className="font-mono text-[12px] text-ui-danger">{item.error}</div>}{' '}
                        {item.assertionResults.length === 0 && !item.error && (
                          <div className="text-[12px] text-ui-muted"> No assertions configured for this endpoint. </div>
                        )}{' '}
                        {item.assertionResults.map((asr) => (
                          <div key={asr.ruleId} className="flex items-center justify-between gap-3 py-1 text-[12px]">
                            {' '}
                            <div className="flex items-center gap-2 min-w-0">
                              {' '}
                              {asr.passed ? (
                                <CheckCircle2 className="w-3.5 h-3.5 text-ui-green shrink-0" />
                              ) : (
                                <XCircle className="w-3.5 h-3.5 text-ui-danger shrink-0" />
                              )}{' '}
                              <span className="text-ui-ink truncate">{asr.label}</span>{' '}
                            </div>{' '}
                            <span className="font-mono text-[11px] text-ui-secondary shrink-0">
                              {' '}
                              Actual:{' '}
                              <span className={asr.passed ? 'text-ui-green' : 'text-ui-danger'}>
                                {' '}
                                {asr.actual}{' '}
                              </span>{' '}
                            </span>{' '}
                          </div>
                        ))}{' '}
                      </div>
                    )}{' '}
                  </div>
                );
              })}{' '}
            </div>
          )}{' '}
        </div>{' '}
      </main>{' '}
    </div>
  );
}
