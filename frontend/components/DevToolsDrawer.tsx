import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  Activity,
  Clock,
  Cpu,
  Filter,
  Globe,
  HardDrive,
  Plus,
  RotateCcw,
  Search,
  Server,
  SquareTerminal,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ConsoleLogLevel,
  DevConsoleEntry,
  DevNetworkEntry,
  SystemMetricsSnapshot,
  TerminalOutputEvent,
  TerminalSessionInfo,
} from '../types/api';
import { formatBytes, uid } from '../utils/httpUtils';
import { MethodBadge, getStatusColorClasses } from './MethodBadge';

export type DevToolsTab = 'console' | 'network' | 'performance' | 'terminal';

interface DevToolsDrawerProps {
  open: boolean;
  activeTab: DevToolsTab;
  onChangeTab: (tab: DevToolsTab) => void;
  consoleEntries: DevConsoleEntry[];
  networkEntries: DevNetworkEntry[];
  defaultTerminalCwd?: string;
  onClearConsole: () => void;
  onClearNetwork: () => void;
  onClose: () => void;
}

interface TerminalLine {
  id: string;
  kind: 'banner' | 'command' | 'stdout' | 'stderr' | 'info';
  text: string;
}

interface ClientTerminalSession extends TerminalSessionInfo {
  lines: TerminalLine[];
  history: string[];
}

function formatUptime(totalSeconds: number): string {
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export function DevToolsDrawer({
  open,
  activeTab,
  onChangeTab,
  consoleEntries,
  networkEntries,
  defaultTerminalCwd,
  onClearConsole,
  onClearNetwork,
  onClose,
}: DevToolsDrawerProps) {
  const [height, setHeight] = useState(250);
  const [levelFilter, setLevelFilter] = useState<'all' | ConsoleLogLevel>('all');
  const [query, setQuery] = useState('');
  const [selectedNetId, setSelectedNetId] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<SystemMetricsSnapshot | null>(null);

  const [termSessions, setTermSessions] = useState<ClientTerminalSession[]>([]);
  const [activeTermId, setActiveTermId] = useState<string | null>(null);
  const [termInput, setTermInput] = useState('');
  const [termHistoryIdx, setTermHistoryIdx] = useState(-1);
  const [termError, setTermError] = useState('');
  const termOutputRef = useRef<HTMLDivElement>(null);
  const termInputRef = useRef<HTMLInputElement>(null);

  const createTerminalSession = useCallback(async () => {
    if (!isTauri()) return;
    setTermError('');
    try {
      const info = await invoke<TerminalSessionInfo>('terminal_create', {
        cwd: defaultTerminalCwd || null,
      });
      setTermSessions((prev) => [
        ...prev,
        {
          ...info,
          lines: [
            {
              id: uid('tl'),
              kind: 'banner',
              text: `${info.shell} — ${info.cwd}`,
            },
          ],
          history: [],
        },
      ]);
      setActiveTermId(info.id);
    } catch (err) {
      setTermError(String(err));
    }
  }, [defaultTerminalCwd]);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    const unlistenPromise = listen<TerminalOutputEvent>('terminal://output', (ev) => {
      if (!active) return;
      const payload = ev.payload;
      setTermSessions((prev) =>
        prev.map((sess) => {
          if (sess.id !== payload.sessionId) return sess;
          if (payload.stream === 'prompt') {
            return { ...sess, cwd: payload.cwd || sess.cwd };
          }
          if (payload.stream === 'exit') {
            const exitEntry: TerminalLine = {
              id: uid('tl'),
              kind: 'info',
              text: payload.text || 'Session closed.',
            };
            return {
              ...sess,
              alive: false,
              lines: [...sess.lines, exitEntry].slice(-600),
            };
          }
          const kind: TerminalLine['kind'] = payload.stream === 'stderr' ? 'stderr' : 'stdout';
          const lineEntry: TerminalLine = { id: uid('tl'), kind, text: payload.text };
          return {
            ...sess,
            lines: [...sess.lines, lineEntry].slice(-600),
          };
        })
      );
    });
    return () => {
      active = false;
      void unlistenPromise.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (open && activeTab === 'terminal' && isTauri() && termSessions.length === 0) {
      void createTerminalSession();
    }
  }, [open, activeTab, termSessions.length, createTerminalSession]);

  const activeTermSession =
    termSessions.find((s) => s.id === activeTermId) ?? termSessions[0] ?? null;

  useEffect(() => {
    if (termOutputRef.current) {
      termOutputRef.current.scrollTop = termOutputRef.current.scrollHeight;
    }
  }, [activeTermSession?.lines.length]);

  useEffect(() => {
    if (open && activeTab === 'terminal') {
      termInputRef.current?.focus();
    }
  }, [open, activeTab, activeTermId]);

  const closeTerminalSession = async (sessionId: string) => {
    if (isTauri()) {
      await invoke('terminal_close', { sessionId }).catch(() => {});
    }
    setTermSessions((prev) => {
      const next = prev.filter((s) => s.id !== sessionId);
      if (activeTermId === sessionId) {
        setActiveTermId(next[0]?.id ?? null);
      }
      return next;
    });
  };

  const restartTerminalSession = async (session: ClientTerminalSession) => {
    await closeTerminalSession(session.id);
    if (!isTauri()) return;
    try {
      const info = await invoke<TerminalSessionInfo>('terminal_create', {
        title: session.title,
        cwd: session.cwd || defaultTerminalCwd || null,
      });
      setTermSessions((prev) => [
        ...prev,
        {
          ...info,
          lines: [{ id: uid('tl'), kind: 'banner', text: `Restarted ${info.shell} — ${info.cwd}` }],
          history: session.history,
        },
      ]);
      setActiveTermId(info.id);
    } catch (err) {
      setTermError(String(err));
    }
  };

  const submitTerminalCommand = async (rawCmd: string) => {
    const sess = activeTermSession;
    if (!sess) return;
    const trimmed = rawCmd.trim();
    if (trimmed.toLowerCase() === 'clear' || trimmed.toLowerCase() === 'cls') {
      setTermSessions((prev) =>
        prev.map((s) => (s.id === sess.id ? { ...s, lines: [] } : s))
      );
      setTermInput('');
      setTermHistoryIdx(-1);
      return;
    }
    const promptPrefix = sess.shell.includes('PowerShell') ? `PS ${sess.cwd}>` : `${sess.cwd}$`;
    const cmdEntry: TerminalLine = { id: uid('tl'), kind: 'command', text: `${promptPrefix} ${rawCmd}` };
    setTermSessions((prev) =>
      prev.map((s) =>
        s.id === sess.id
          ? {
              ...s,
              lines: [...s.lines, cmdEntry].slice(-600),
              history: trimmed
                ? [trimmed, ...s.history.filter((h) => h !== trimmed)].slice(0, 50)
                : s.history,
            }
          : s
      )
    );
    setTermInput('');
    setTermHistoryIdx(-1);
    if (!isTauri()) return;
    try {
      await invoke('terminal_write', { sessionId: sess.id, command: rawCmd });
    } catch (err) {
      const errEntry: TerminalLine = { id: uid('tl'), kind: 'stderr', text: String(err) };
      setTermSessions((prev) =>
        prev.map((s) =>
          s.id === sess.id
            ? {
                ...s,
                lines: [...s.lines, errEntry],
              }
            : s
        )
      );
    }
  };

  useEffect(() => {
    if (!open || activeTab !== 'performance') return;
    let active = true;
    const poll = async () => {
      if (isTauri()) {
        try {
          const snap = await invoke<SystemMetricsSnapshot>('system_metrics');
          if (active) setMetrics(snap);
        } catch {
          // Ignore transient metrics read errors
        }
      } else {
        const mem = (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory;
        if (active) {
          setMetrics({
            pid: 0,
            uptimeSeconds: Math.floor(performance.now() / 1000),
            memoryMb: mem?.usedJSHeapSize ? Math.round((mem.usedJSHeapSize / (1024 * 1024)) * 100) / 100 : 0,
            cpuPercent: 0,
            platform: 'browser/web',
          });
        }
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [open, activeTab]);

  const filteredConsole = useMemo(() => {
    const q = query.trim().toLowerCase();
    return consoleEntries.filter((entry) => {
      if (levelFilter !== 'all' && entry.level !== levelFilter) return false;
      if (!q) return true;
      return (
        entry.message.toLowerCase().includes(q) ||
        entry.source.toLowerCase().includes(q) ||
        (entry.requestName ?? '').toLowerCase().includes(q)
      );
    });
  }, [consoleEntries, levelFilter, query]);

  const filteredNetwork = useMemo(() => {
    const q = query.trim().toLowerCase();
    return networkEntries.filter((entry) => {
      if (!q) return true;
      return (
        entry.url.toLowerCase().includes(q) ||
        entry.method.toLowerCase().includes(q) ||
        entry.requestName.toLowerCase().includes(q) ||
        String(entry.status).includes(q)
      );
    });
  }, [networkEntries, query]);

  const selectedNetwork =
    filteredNetwork.find((item) => item.id === selectedNetId) ?? filteredNetwork[0] ?? null;

  if (!open) return null;

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = height;
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(540, Math.max(150, startHeight + (startY - ev.clientY)));
      setHeight(next);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <section
      aria-label="Developer Tools"
      style={{ height: `${height}px` }}
      className="relative flex flex-col bg-ui-surface border-t border-ui-border shrink-0 z-20"
    >
      {/* Top Drag Handle */}
      <div
        role="separator"
        aria-orientation="horizontal"
        onMouseDown={startResize}
        className="absolute -top-[3px] inset-x-0 h-[6px] cursor-row-resize hover:bg-ui-accent/50 transition-colors z-30"
      />

      {/* Drawer Tab Header */}
      <div className="h-[34px] px-3 border-b border-ui-border flex items-center justify-between gap-2 shrink-0 bg-ui-surface">
        <div className="flex items-center gap-1 h-full overflow-x-auto">
          {(
            [
              { id: 'console', label: 'Console', icon: Terminal, count: consoleEntries.length },
              { id: 'network', label: 'Network', icon: Globe, count: networkEntries.length },
              { id: 'performance', label: 'Performance', icon: Activity, count: 0 },
              { id: 'terminal', label: 'Terminal', icon: SquareTerminal, count: termSessions.length },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onChangeTab(tab.id)}
                className={`relative h-full px-2.5 inline-flex items-center gap-1.5 text-[12px] font-medium whitespace-nowrap cursor-pointer transition-colors ${
                  active ? 'text-ui-ink' : 'text-ui-secondary hover:text-ui-ink'
                }`}
              >
                <Icon className={`w-3.5 h-3.5 ${active ? 'text-ui-accent' : 'text-ui-muted'}`} />
                <span>{tab.label}</span>
                {tab.count > 0 && (
                  <span className="font-mono text-[10px] text-ui-muted tabular-nums">
                    ({tab.count})
                  </span>
                )}
                {active && (
                  <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-ui-accent" />
                )}
              </button>
            );
          })}
        </div>

        {/* Right Filter / Actions */}
        <div className="flex items-center gap-2 shrink-0">
          {(activeTab === 'console' || activeTab === 'network') && (
            <div className="relative flex items-center">
              <Search className="w-3 h-3 text-ui-muted absolute left-2 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter..."
                className="h-[24px] w-[140px] pl-6 pr-2 rounded-[4px] border border-ui-border bg-ui-canvas text-[11px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
              />
            </div>
          )}

          {activeTab === 'console' && (
            <div className="inline-flex items-center gap-1 rounded-[4px] border border-ui-border bg-ui-canvas px-1.5 h-[24px]">
              <Filter className="w-3 h-3 text-ui-muted" />
              <select
                aria-label="Filter console level"
                value={levelFilter}
                onChange={(e) => setLevelFilter(e.target.value as 'all' | ConsoleLogLevel)}
                className="bg-transparent text-[11px] text-ui-ink focus:outline-none cursor-pointer"
              >
                <option value="all">All</option>
                <option value="log">Log</option>
                <option value="warn">Warn</option>
                <option value="error">Error</option>
              </select>
            </div>
          )}

          {activeTab === 'console' && consoleEntries.length > 0 && (
            <button
              type="button"
              title="Clear console"
              onClick={onClearConsole}
              className="h-[24px] px-1.5 inline-flex items-center rounded text-ui-secondary hover:bg-ui-hover hover:text-ui-danger cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}

          {activeTab === 'network' && networkEntries.length > 0 && (
            <button
              type="button"
              title="Clear network log"
              onClick={onClearNetwork}
              className="h-[24px] px-1.5 inline-flex items-center rounded text-ui-secondary hover:bg-ui-hover hover:text-ui-danger cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            aria-label="Close Dev Tools"
            title="Close Dev Tools"
            onClick={onClose}
            className="h-[24px] w-[24px] inline-flex items-center justify-center rounded text-ui-secondary hover:bg-ui-hover hover:text-ui-ink cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Tab Body */}
      <div className="flex-1 min-h-0 overflow-hidden bg-ui-canvas">
        {activeTab === 'console' && (
          <div className="h-full overflow-y-auto">
            {filteredConsole.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center p-4 text-center">
                <div className="w-9 h-9 rounded-[6px] border border-ui-border bg-ui-surface flex items-center justify-center mb-2">
                  <Terminal className="w-4 h-4 text-ui-muted" />
                </div>
                <div className="text-[12.5px] font-medium text-ui-ink">No logs to display</div>
                <div className="text-[11px] text-ui-muted mt-0.5">
                  Script console.log, test assertions, and HTTP errors will appear here.
                </div>
              </div>
            ) : (
              <div className="divide-y divide-ui-border/60 font-mono text-[11.5px]">
                {filteredConsole.map((entry) => {
                  const levelStyles =
                    entry.level === 'error'
                      ? 'text-ui-danger bg-ui-danger/10'
                      : entry.level === 'warn'
                        ? 'text-ui-amber bg-ui-amber/10'
                        : 'text-ui-secondary bg-ui-elevated/35';
                  return (
                    <div
                      key={entry.id}
                      className={`px-3 py-1.5 flex items-start gap-2.5 ${
                        entry.level === 'error'
                          ? 'bg-ui-danger/6'
                          : entry.level === 'warn'
                            ? 'bg-ui-amber/5'
                            : ''
                      }`}
                    >
                      <span className="text-[10.5px] text-ui-muted shrink-0 tabular-nums">
                        {entry.timestamp}
                      </span>
                      <span className={`px-1.5 py-0.2 rounded text-[10px] uppercase shrink-0 ${levelStyles}`}>
                        {entry.level}
                      </span>
                      <span className="px-1.5 py-0.2 rounded bg-ui-elevated text-ui-secondary text-[10px] shrink-0">
                        {entry.source}
                      </span>
                      {entry.requestName && (
                        <span className="text-ui-key shrink-0 max-w-[180px] truncate">
                          [{entry.requestName}]
                        </span>
                      )}
                      <span className="text-ui-ink whitespace-pre-wrap break-all flex-1 min-w-0">
                        {entry.message}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {activeTab === 'network' && (
          <div className="h-full flex min-h-0">
            <div className="flex-1 min-w-0 overflow-y-auto divide-y divide-ui-border/60">
              {filteredNetwork.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center p-4 text-center">
                  <Globe className="w-6 h-6 text-ui-muted mb-2 opacity-70" />
                  <div className="text-[12.5px] font-medium text-ui-ink">No network calls yet</div>
                  <div className="text-[11px] text-ui-muted mt-0.5">
                    Send any request to inspect HTTP traffic here.
                  </div>
                </div>
              ) : (
                filteredNetwork.map((entry) => {
                  const selected = selectedNetwork?.id === entry.id;
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => setSelectedNetId(entry.id)}
                      className={`w-full px-3 py-1.5 flex items-center justify-between gap-2 text-left text-[11.5px] cursor-pointer transition-colors ${
                        selected ? 'bg-ui-elevated text-ui-ink' : 'hover:bg-ui-surface/80 text-ui-secondary'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <MethodBadge method={(entry.method as 'GET') || 'GET'} compact />
                        <span
                          className={`font-mono text-[10.5px] px-1.5 py-0.2 rounded border shrink-0 ${getStatusColorClasses(
                            entry.status
                          )}`}
                        >
                          {entry.status || 'ERR'}
                        </span>
                        <span className="font-mono text-ui-ink truncate">{entry.url}</span>
                      </div>
                      <div className="flex items-center gap-3 shrink-0 font-mono text-[10.5px] text-ui-muted tabular-nums">
                        <span>{entry.durationMs} ms</span>
                        <span>{formatBytes(entry.sizeBytes)}</span>
                        <span>{entry.timestamp}</span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {selectedNetwork && (
              <div className="w-[45%] border-l border-ui-border bg-ui-surface overflow-y-auto p-3 space-y-3 text-[11.5px]">
                <div className="space-y-0.5">
                  <div className="text-[11px] font-semibold text-ui-ink">
                    {selectedNetwork.method} · {selectedNetwork.status || 'Error'} {selectedNetwork.statusText}
                  </div>
                  <div className="font-mono text-[11px] text-ui-secondary break-all">
                    {selectedNetwork.url}
                  </div>
                </div>

                <div>
                  <div className="text-[10.5px] font-semibold uppercase tracking-wider text-ui-muted mb-1">
                    Request Headers ({Object.keys(selectedNetwork.requestHeaders).length})
                  </div>
                  <pre className="p-2 rounded bg-ui-canvas border border-ui-border font-mono text-[10.5px] text-ui-secondary overflow-x-auto">
                    {Object.entries(selectedNetwork.requestHeaders).length
                      ? Object.entries(selectedNetwork.requestHeaders)
                          .map(([k, v]) => `${k}: ${v}`)
                          .join('\n')
                      : '(none)'}
                  </pre>
                </div>

                <div>
                  <div className="text-[10.5px] font-semibold uppercase tracking-wider text-ui-muted mb-1">
                    Response Headers ({Object.keys(selectedNetwork.responseHeaders).length})
                  </div>
                  <pre className="p-2 rounded bg-ui-canvas border border-ui-border font-mono text-[10.5px] text-ui-secondary overflow-x-auto">
                    {Object.entries(selectedNetwork.responseHeaders).length
                      ? Object.entries(selectedNetwork.responseHeaders)
                          .map(([k, v]) => `${k}: ${v}`)
                          .join('\n')
                      : '(none)'}
                  </pre>
                </div>

                {(selectedNetwork.error || selectedNetwork.responseBody) && (
                  <div>
                    <div className="text-[10.5px] font-semibold uppercase tracking-wider text-ui-muted mb-1">
                      Response Body Preview
                    </div>
                    <pre className="p-2 rounded bg-ui-canvas border border-ui-border font-mono text-[10.5px] text-ui-ink max-h-[140px] overflow-auto whitespace-pre-wrap break-all">
                      {selectedNetwork.error || selectedNetwork.responseBody.slice(0, 4000)}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {activeTab === 'performance' && (
          <div className="h-full overflow-y-auto p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-[12px] font-semibold text-ui-ink">System Resources</div>
              <span className="font-mono text-[10.5px] text-ui-muted">
                {metrics?.platform || 'desktop'}
              </span>
            </div>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="rounded-[8px] border border-ui-border bg-ui-surface p-3.5 space-y-1">
                <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-ui-secondary">
                  <Cpu className="w-3.5 h-3.5 text-ui-accent" />
                  <span>CPU Usage</span>
                </div>
                <div className="text-[20px] font-semibold text-ui-ink tabular-nums">
                  {metrics ? `${metrics.cpuPercent.toFixed(1)}%` : '—'}
                </div>
                <div className="text-[11px] text-ui-muted">Process CPU usage</div>
              </div>

              <div className="rounded-[8px] border border-ui-border bg-ui-surface p-3.5 space-y-1">
                <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-ui-secondary">
                  <HardDrive className="w-3.5 h-3.5 text-ui-blue" />
                  <span>Memory Usage</span>
                </div>
                <div className="text-[20px] font-semibold text-ui-ink tabular-nums">
                  {metrics ? `${metrics.memoryMb.toFixed(2)} MB` : '—'}
                </div>
                <div className="text-[11px] text-ui-muted">Working set memory</div>
              </div>

              <div className="rounded-[8px] border border-ui-border bg-ui-surface p-3.5 space-y-1">
                <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-ui-secondary">
                  <Clock className="w-3.5 h-3.5 text-ui-green" />
                  <span>Uptime</span>
                </div>
                <div className="text-[20px] font-semibold text-ui-ink tabular-nums">
                  {metrics ? formatUptime(metrics.uptimeSeconds) : '—'}
                </div>
                <div className="text-[11px] text-ui-muted">Process runtime</div>
              </div>

              <div className="rounded-[8px] border border-ui-border bg-ui-surface p-3.5 space-y-1">
                <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-ui-secondary">
                  <Server className="w-3.5 h-3.5 text-ui-purple" />
                  <span>Process ID</span>
                </div>
                <div className="text-[20px] font-semibold text-ui-ink tabular-nums font-mono">
                  {metrics?.pid ? metrics.pid : 'Web'}
                </div>
                <div className="text-[11px] text-ui-muted">Main process PID</div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'terminal' && (
          <div className="h-full flex min-h-0">
            {!isTauri() ? (
              <div className="flex-1 flex flex-col items-center justify-center p-4 text-center">
                <SquareTerminal className="w-6 h-6 text-ui-muted mb-2 opacity-75" />
                <div className="text-[12.5px] font-medium text-ui-ink">Terminal Khusus Aplikasi Desktop</div>
                <div className="text-[11px] text-ui-muted mt-0.5">
                  Jalankan <code>postdove-desktop.exe</code> untuk membuka sesi Windows PowerShell / Shell lokal.
                </div>
              </div>
            ) : (
              <>
                {/* Sessions Sidebar */}
                <aside className="w-[185px] bg-ui-surface border-r border-ui-border flex flex-col shrink-0">
                  <div className="h-[30px] px-2.5 border-b border-ui-border flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-ui-secondary">Sessions</span>
                    <button
                      type="button"
                      title="New Terminal Session"
                      aria-label="New Terminal Session"
                      onClick={() => void createTerminalSession()}
                      className="p-1 rounded hover:bg-ui-elevated text-ui-secondary hover:text-ui-ink cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div className="flex-1 overflow-y-auto p-1 space-y-0.5">
                    {termSessions.map((sess) => {
                      const active = activeTermSession?.id === sess.id;
                      return (
                        <div
                          key={sess.id}
                          onClick={() => setActiveTermId(sess.id)}
                          className={`group flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-[4px] text-[11.5px] cursor-pointer ${
                            active
                              ? 'bg-ui-elevated text-ui-ink font-medium'
                              : 'text-ui-secondary hover:bg-ui-elevated/50 hover:text-ui-ink'
                          }`}
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                sess.alive ? 'bg-ui-green' : 'bg-ui-danger'
                              }`}
                            />
                            <span className="truncate">{sess.title}</span>
                          </div>
                          <button
                            type="button"
                            aria-label={`Close ${sess.title}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void closeTerminalSession(sess.id);
                            }}
                            className="opacity-60 group-hover:opacity-100 p-0.5 rounded hover:bg-ui-hover hover:text-ui-danger cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </aside>

                {/* Active Shell Pane */}
                <div
                  className="flex-1 min-w-0 flex flex-col bg-ui-canvas font-mono text-[12px]"
                  onClick={() => termInputRef.current?.focus()}
                >
                  {activeTermSession ? (
                    <>
                      <div className="h-[30px] px-3 border-b border-ui-border/70 bg-ui-surface/40 flex items-center justify-between gap-2 text-[11px] shrink-0">
                        <div className="flex items-center gap-2 min-w-0 text-ui-secondary">
                          <span className="font-semibold text-ui-ink shrink-0">
                            {activeTermSession.shell}
                          </span>
                          <span className="truncate text-ui-muted" title={activeTermSession.cwd}>
                            {activeTermSession.cwd}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void restartTerminalSession(activeTermSession);
                            }}
                            className="px-2 py-0.5 rounded border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[10.5px] text-ui-secondary hover:text-ui-ink inline-flex items-center gap-1 cursor-pointer"
                          >
                            <RotateCcw className="w-3 h-3" />
                            Restart
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setTermSessions((prev) =>
                                prev.map((s) =>
                                  s.id === activeTermSession.id ? { ...s, lines: [] } : s
                                )
                              );
                            }}
                            className="px-2 py-0.5 rounded border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[10.5px] text-ui-secondary hover:text-ui-ink cursor-pointer"
                          >
                            Clear
                          </button>
                        </div>
                      </div>

                      <div ref={termOutputRef} className="flex-1 min-h-0 overflow-y-auto px-3 py-2 space-y-0.5 leading-5">
                        {activeTermSession.lines.map((line) => (
                          <div
                            key={line.id}
                            className={`whitespace-pre-wrap break-all ${
                              line.kind === 'stderr'
                                ? 'text-ui-danger'
                                : line.kind === 'command'
                                  ? 'text-ui-key font-medium'
                                  : line.kind === 'banner' || line.kind === 'info'
                                    ? 'text-ui-muted'
                                    : 'text-ui-ink'
                            }`}
                          >
                            {line.text || '\u00A0'}
                          </div>
                        ))}
                        {termError && <div className="text-ui-danger">{termError}</div>}
                      </div>

                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void submitTerminalCommand(termInput);
                        }}
                        className="px-3 py-1.5 border-t border-ui-border/70 bg-ui-surface/35 flex items-center gap-2 shrink-0"
                      >
                        <span className="text-ui-green shrink-0 select-none">
                          {activeTermSession.shell.includes('PowerShell')
                            ? `PS ${activeTermSession.cwd}>`
                            : `${activeTermSession.cwd}$`}
                        </span>
                        <input
                          ref={termInputRef}
                          type="text"
                          disabled={!activeTermSession.alive}
                          value={termInput}
                          onChange={(e) => {
                            setTermInput(e.target.value);
                            setTermHistoryIdx(-1);
                          }}
                          onKeyDown={(e) => {
                            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'l') {
                              e.preventDefault();
                              setTermSessions((prev) =>
                                prev.map((s) =>
                                  s.id === activeTermSession.id ? { ...s, lines: [] } : s
                                )
                              );
                              return;
                            }
                            if (e.key === 'ArrowUp') {
                              e.preventDefault();
                              const hist = activeTermSession.history;
                              if (!hist.length) return;
                              const nextIdx = Math.min(hist.length - 1, termHistoryIdx + 1);
                              setTermHistoryIdx(nextIdx);
                              setTermInput(hist[nextIdx]);
                            } else if (e.key === 'ArrowDown') {
                              e.preventDefault();
                              const hist = activeTermSession.history;
                              if (termHistoryIdx <= 0) {
                                setTermHistoryIdx(-1);
                                setTermInput('');
                              } else {
                                const nextIdx = termHistoryIdx - 1;
                                setTermHistoryIdx(nextIdx);
                                setTermInput(hist[nextIdx]);
                              }
                            }
                          }}
                          placeholder={
                            activeTermSession.alive
                              ? 'Ketik perintah (mis. dir, git status, curl, node -v)...'
                              : 'Sesi berhenti — klik Restart'
                          }
                          spellCheck={false}
                          autoComplete="off"
                          className="flex-1 min-w-0 bg-transparent text-ui-ink placeholder-ui-muted focus:outline-none"
                        />
                      </form>
                    </>
                  ) : (
                    <div className="flex-1 flex flex-col items-center justify-center p-4 gap-2 text-ui-muted">
                      <span>Belum ada sesi terminal aktif.</span>
                      <button
                        type="button"
                        onClick={() => void createTerminalSession()}
                        className="px-3 py-1 rounded bg-ui-accent hover:bg-ui-accent-hover text-white text-[11.5px] font-sans font-medium cursor-pointer"
                      >
                        + Buka PowerShell
                      </button>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
