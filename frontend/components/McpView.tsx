import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  Lock,
  Play,
  Power,
  RefreshCw,
  Shield,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react';
import type {
  McpConfigPatch,
  McpSelfTestResult,
  McpStatus,
} from '../types/api';
import { HighlightedCodeBlock } from './ScriptCodeEditor';
import { DEFAULT_MCP_SKILL, buildDefaultMcpSkillMarkdown } from '../data/defaultMcpSkill';

type ClientGuideId = 'antigravity' | 'cursor' | 'claude' | 'vscode' | 'curl';

interface McpViewProps {
  desktopSupported: boolean;
  status: McpStatus | null;
  busy: boolean;
  error: string | null;
  selfTestResult: McpSelfTestResult | null;
  onToggleServer: (enable: boolean) => void;
  onUpdateConfig: (patch: McpConfigPatch) => void;
  onRegenerateToken: () => void;
  onSelfTest: () => void;
  onClearLogs: () => void;
  workspaceCounts: {
    folders: number;
    requests: number;
    environments: number;
    activeEnvName: string;
  };
}

const CLIENT_TABS: Array<{ id: ClientGuideId; label: string }> = [
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'claude', label: 'Claude Code / Desktop' },
  { id: 'vscode', label: 'VS Code / Windsurf' },
  { id: 'curl', label: 'cURL & SSE Test' },
];

const EXAMPLE_PROMPTS = [
  'List all collections and endpoints available in PostDove.',
  'Inspect request details along with the active environment in PostDove (do not reveal secrets).',
  'Run the most relevant request in PostDove and summarize the HTTP status and response payload.',
  'Compare the current endpoint response against the expected JSON schema.',
];

const MCP_TOOLS: Array<{ name: string; desc: string; write: boolean }> = [
  { name: 'list_collections', desc: 'List active collections & folders', write: false },
  { name: 'list_requests', desc: 'Search requests by name/URL/method', write: false },
  { name: 'get_request', desc: 'Inspect headers, params, body, and scripts', write: false },
  { name: 'list_environments', desc: 'List environments & variables', write: false },
  { name: 'list_scenarios', desc: 'List TestRail scenarios (role, variables, QA)', write: false },
  { name: 'list_test_cases', desc: 'List TestRail test cases & priorities', write: false },
  { name: 'send_saved_request', desc: 'Execute a saved request with active environment', write: false },
  { name: 'send_http_request', desc: 'Send an ad-hoc HTTP request directly', write: false },
  { name: 'create_collection', desc: 'Create a new collection or subfolder', write: true },
  { name: 'rename_collection', desc: 'Rename a collection or subfolder', write: true },
  { name: 'move_collection', desc: 'Move a collection/folder to another parent or root', write: true },
  { name: 'duplicate_collection', desc: 'Duplicate a collection or subfolder with its contents', write: true },
  { name: 'delete_collection', desc: 'Delete a collection or subfolder (cascades contents)', write: true },
  { name: 'create_request', desc: 'Create a new request in a collection', write: true },
  { name: 'update_request', desc: 'Update URL, headers, params, body, assertions, scripts', write: true },
  { name: 'duplicate_request', desc: 'Duplicate a saved request', write: true },
  { name: 'delete_request', desc: 'Delete a saved request from a collection', write: true },
  { name: 'create_environment', desc: 'Create a new environment with initial variables', write: true },
  { name: 'update_environment', desc: 'Rename, update description, or activate environment', write: true },
  { name: 'duplicate_environment', desc: 'Duplicate an environment and its variables', write: true },
  { name: 'delete_environment', desc: 'Delete an environment', write: true },
  { name: 'set_environment_variable', desc: 'Set or update a variable/token in an environment', write: true },
  { name: 'delete_environment_variable', desc: 'Delete a variable from an environment', write: true },
  { name: 'create_scenario', desc: 'Create a TestRail scenario (role, variables, QA sheet)', write: true },
  { name: 'update_scenario', desc: 'Update a scenario, QA result, or variables', write: true },
  { name: 'delete_scenario', desc: 'Delete a scenario from TestRail', write: true },
  { name: 'attach_scenario_image', desc: 'Attach a Before/After screenshot or video recording to a scenario', write: true },
  { name: 'delete_scenario_image', desc: 'Remove a Before/After screenshot or video from a scenario', write: true },
  { name: 'attach_scenario_attachment', desc: 'Upload a file (PDF/CSV/log/etc.) or link attachment', write: true },
  { name: 'delete_scenario_attachment', desc: 'Remove a file or link attachment from a scenario', write: true },
  { name: 'create_test_case', desc: 'Create a TestRail test case', write: true },
  { name: 'update_test_case', desc: 'Update a TestRail test case', write: true },
  { name: 'delete_test_case', desc: 'Delete a TestRail test case', write: true },
];

const DEFAULT_DISABLED_TOOLS = MCP_TOOLS.filter((t) => t.write).map((t) => t.name);

function formatClock(timestampMs: number): string {
  try {
    return new Date(timestampMs).toLocaleTimeString([], {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

export function McpView({
  desktopSupported,
  status,
  busy,
  error,
  selfTestResult,
  onToggleServer,
  onUpdateConfig,
  onRegenerateToken,
  onSelfTest,
  onClearLogs,
  workspaceCounts,
}: McpViewProps) {
  const [clientTab, setClientTab] = useState<ClientGuideId>('antigravity');
  const [portInput, setPortInput] = useState<string>(String(status?.preferredPort ?? 46330));
  const [showToken, setShowToken] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [skillExpanded, setSkillExpanded] = useState(true);
  const defaultSkillMarkdown = useMemo(() => buildDefaultMcpSkillMarkdown(MCP_TOOLS), []);

  const handleExportDefaultSkill = () => {
    const blob = new Blob([defaultSkillMarkdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = DEFAULT_MCP_SKILL.filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  useEffect(() => {
    if (status?.preferredPort) {
      setPortInput(String(status.preferredPort));
    }
  }, [status?.preferredPort]);

  const activePort = status?.port ?? status?.preferredPort ?? 46330;
  const endpointUrl = status?.endpointUrl ?? `http://127.0.0.1:${activePort}/mcp`;
  const sseUrl = status?.sseUrl ?? `http://127.0.0.1:${activePort}/sse`;
  // The token exists only once the server has started; never show a fake one that
  // users could copy into a client and get auth failures.
  const hasToken = Boolean(status?.token);
  const tokenValue = status?.token || '<start the server to get a token>';
  const requireAuth = status?.requireAuth ?? true;
  const running = Boolean(status?.running);
  const allowWrite = Boolean(status?.allowWrite);

  function copyText(key: string, text: string) {
    if (!navigator.clipboard) return;
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    }, () => setCopiedKey(null));
  }

  const configSnippet = useMemo(() => {
    const authHeaders = requireAuth
      ? { Authorization: `Bearer ${tokenValue}` }
      : undefined;

    if (clientTab === 'antigravity') {
      return JSON.stringify(
        {
          mcpServers: {
            postdove: {
              serverUrl: endpointUrl,
              ...(authHeaders ? { headers: authHeaders } : {}),
            },
          },
        },
        null,
        2
      );
    }

    if (clientTab === 'cursor') {
      return JSON.stringify(
        {
          mcpServers: {
            postdove: {
              url: endpointUrl,
              ...(authHeaders ? { headers: authHeaders } : {}),
            },
          },
        },
        null,
        2
      );
    }

    if (clientTab === 'claude') {
      return `# Option 1: Claude Code CLI (Streamable HTTP)
claude mcp add --transport http postdove ${endpointUrl}${
        requireAuth ? ` --header "Authorization: Bearer ${tokenValue}"` : ''
      }

# Option 2: JSON Config (mcpServers)
${JSON.stringify(
  {
    mcpServers: {
      postdove: {
        type: 'http',
        url: endpointUrl,
        ...(authHeaders ? { headers: authHeaders } : {}),
      },
    },
  },
  null,
  2
)}`;
    }

    if (clientTab === 'vscode') {
      return JSON.stringify(
        {
          servers: {
            postdove: {
              type: 'http',
              url: endpointUrl,
              ...(authHeaders ? { headers: authHeaders } : {}),
            },
          },
        },
        null,
        2
      );
    }

    return `# 1. Check health endpoint
curl.exe -s http://127.0.0.1:${activePort}/health

# 2. Handshake initialize + list tools (Streamable HTTP)
curl.exe -s -X POST ${endpointUrl} \\
  -H "Content-Type: application/json" \\${
    requireAuth ? `\n  -H "Authorization: Bearer ${tokenValue}" \\` : ''
  }
  -d "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":1,\\"method\\":\\"tools/list\\",\\"params\\":{}}"

# 3. Legacy SSE Endpoint (for older MCP clients)
# ${sseUrl}`;
  }, [activePort, clientTab, endpointUrl, requireAuth, sseUrl, tokenValue]);

  const snippetLang = clientTab === 'claude' || clientTab === 'curl' ? 'curl' : 'json';

  const handleApplyPort = () => {
    const parsed = Number.parseInt(portInput.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 1024 || parsed > 65535) return;
    onUpdateConfig({ port: parsed });
  };

  return (
    <div className="h-full w-full overflow-y-auto bg-ui-canvas text-ui-ink">
      <div className="max-w-[1340px] mx-auto p-4 lg:p-6 space-y-4">
        {/* Top Hero Banner */}
        <section className="rounded-[8px] border border-ui-border bg-ui-surface p-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2.5 flex-wrap">
              <h1 className="text-[16px] font-semibold tracking-tight text-ui-ink">
                PostDove Local MCP Server
              </h1>
              <span
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-mono font-medium border ${
                  running
                    ? 'bg-ui-green/12 text-ui-green border-ui-green/35'
                    : 'bg-ui-elevated text-ui-secondary border-ui-border'
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full ${
                    running ? 'bg-ui-green animate-pulse' : 'bg-ui-muted'
                  }`}
                />
                {running ? `ACTIVE · 127.0.0.1:${activePort}` : 'OFFLINE'}
              </span>
              <span className="px-2 py-0.5 rounded bg-ui-elevated border border-ui-border text-[10px] font-mono text-ui-muted">
                MCP Spec 2025-11-25
              </span>
            </div>
            <p className="text-[12px] text-ui-secondary max-w-[740px]">
              Enable the MCP Server so AI agents like Antigravity, Cursor, or Claude can read your collections ({workspaceCounts.folders} folders, {workspaceCounts.requests} requests), use the <span className="font-mono text-ui-ink">{workspaceCounts.activeEnvName}</span> environment, and execute requests directly through PostDove.
            </p>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              disabled={!desktopSupported || busy || !running}
              onClick={onSelfTest}
              className="h-[36px] px-3 inline-flex items-center gap-1.5 rounded-[5px] border border-ui-border bg-ui-elevated hover:bg-ui-hover disabled:opacity-45 disabled:cursor-not-allowed text-[12px] font-medium text-ui-ink cursor-pointer transition-colors"
            >
              <Play className="w-3.5 h-3.5 text-ui-accent" />
              Test Ping
            </button>
            <button
              type="button"
              disabled={!desktopSupported || busy}
              onClick={() => onToggleServer(!running)}
              className={`h-[36px] px-4 inline-flex items-center gap-2 rounded-[5px] text-[12px] font-semibold cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                running
                  ? 'bg-ui-danger/15 hover:bg-ui-danger/25 text-ui-danger border border-ui-danger/40'
                  : 'bg-ui-accent hover:bg-ui-accent-hover text-white'
              }`}
            >
              <Power className="w-3.5 h-3.5" />
              {running ? 'Stop MCP Server' : 'Start MCP Server'}
            </button>
          </div>
        </section>

        {!desktopSupported && (
          <div className="rounded-[6px] border border-ui-amber/40 bg-ui-amber/10 px-4 py-3 text-[12px] text-ui-ink flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-ui-amber shrink-0 mt-0.5" />
            <div>
              <strong>Web Browser Mode:</strong> Opening a local TCP port is only available in the desktop app{' '}
              <span className="font-mono">postdove-desktop.exe</span>. You can still view the configuration guide below.
            </div>
          </div>
        )}

        {(error || status?.lastError) && (
          <div className="rounded-[6px] border border-ui-danger/40 bg-ui-danger/10 px-4 py-2.5 text-[12px] text-ui-danger flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error || status?.lastError}</span>
          </div>
        )}

        {selfTestResult && (
          <div
            className={`rounded-[6px] border px-4 py-2.5 text-[12px] flex items-center justify-between gap-2 ${
              selfTestResult.ok
                ? 'border-ui-green/35 bg-ui-green/10 text-ui-green'
                : 'border-ui-danger/35 bg-ui-danger/10 text-ui-danger'
            }`}
          >
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{selfTestResult.detail}</span>
            </div>
            <span className="font-mono text-[11px] opacity-85">
              HTTP {selfTestResult.statusCode} · {selfTestResult.latencyMs}ms
            </span>
          </div>
        )}

        {/* Main 2-column grid */}
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
          {/* LEFT COLUMN: Controls, Security & Live Logs */}
          <div className="xl:col-span-5 space-y-4">
            {/* Endpoint & Port Card */}
            <section className="rounded-[8px] border border-ui-border bg-ui-surface p-4 space-y-3.5">
              <div className="flex items-center justify-between">
                <h2 className="text-[13px] font-semibold text-ui-ink flex items-center gap-2">
                  <Terminal className="w-4 h-4 text-ui-accent" />
                  Host Port & Endpoint
                </h2>
                <span className="text-[11px] font-mono text-ui-muted">
                  Sessions: {status?.activeSessions ?? 0}
                </span>
              </div>

              <div className="space-y-2">
                <label className="block text-[11px] font-medium text-ui-secondary">
                  Streamable HTTP Endpoint (Recommended for Antigravity &amp; Modern MCP)
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    readOnly
                    value={endpointUrl}
                    className="flex-1 min-w-0 h-[32px] px-2.5 rounded-[4px] bg-ui-canvas border border-ui-border font-mono text-[12px] text-ui-ink select-all"
                  />
                  <button
                    type="button"
                    onClick={() => copyText('endpoint', endpointUrl)}
                    className="h-[32px] px-2.5 inline-flex items-center gap-1 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11px] text-ui-ink cursor-pointer"
                  >
                    {copiedKey === 'endpoint' ? <Check className="w-3.5 h-3.5 text-ui-green" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedKey === 'endpoint' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                <label className="block text-[11px] font-medium text-ui-secondary">
                  Legacy HTTP+SSE Endpoint
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    readOnly
                    value={sseUrl}
                    className="flex-1 min-w-0 h-[32px] px-2.5 rounded-[4px] bg-ui-canvas border border-ui-border font-mono text-[12px] text-ui-secondary select-all"
                  />
                  <button
                    type="button"
                    onClick={() => copyText('sse', sseUrl)}
                    className="h-[32px] px-2.5 inline-flex items-center gap-1 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11px] text-ui-ink cursor-pointer"
                  >
                    {copiedKey === 'sse' ? <Check className="w-3.5 h-3.5 text-ui-green" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedKey === 'sse' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>

              <div className="pt-1 border-t border-ui-border grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                <div>
                  <label className="block text-[11px] font-medium text-ui-secondary mb-1">
                    Host Port (1024–65535)
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={1024}
                      max={65535}
                      disabled={!desktopSupported || busy}
                      value={portInput}
                      onChange={(e) => setPortInput(e.target.value)}
                      className="w-full h-[32px] px-2.5 rounded-[4px] bg-ui-canvas border border-ui-border font-mono text-[12px] text-ui-ink"
                    />
                    <button
                      type="button"
                      disabled={!desktopSupported || busy || Number(portInput) === status?.preferredPort}
                      onClick={handleApplyPort}
                      className="h-[32px] px-2.5 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover disabled:opacity-45 text-[11px] font-medium cursor-pointer shrink-0"
                    >
                      Apply
                    </button>
                  </div>
                </div>
                <div className="space-y-1.5 pb-0.5">
                  <label className="flex items-center gap-2 text-[12px] text-ui-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={!desktopSupported || busy}
                      checked={Boolean(status?.autoStart)}
                      onChange={(e) => onUpdateConfig({ autoStart: e.target.checked })}
                      className="accent-ui-accent cursor-pointer"
                    />
                    <span>Auto-start when PostDove opens</span>
                  </label>
                  <label className="flex items-center gap-2 text-[12px] text-ui-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={!desktopSupported || busy}
                      checked={status?.autoFallbackPort ?? true}
                      onChange={(e) => onUpdateConfig({ autoFallbackPort: e.target.checked })}
                      className="accent-ui-accent cursor-pointer"
                    />
                    <span>Auto-fallback if port is in use</span>
                  </label>
                </div>
              </div>
            </section>

            {/* Security & Permissions Card */}
            <section className="rounded-[8px] border border-ui-border bg-ui-surface p-4 space-y-3.5">
              <div className="flex items-center justify-between">
                <h2 className="text-[13px] font-semibold text-ui-ink flex items-center gap-2">
                  <Shield className="w-4 h-4 text-ui-accent" />
                  Security &amp; AI Access Permissions
                </h2>
                <span className="inline-flex items-center gap-1 text-[11px] text-ui-green">
                  <Lock className="w-3 h-3" /> Loopback Only
                </span>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] font-medium text-ui-secondary">
                    Bearer Token
                  </label>
                  <label className="flex items-center gap-1.5 text-[11px] text-ui-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={!desktopSupported || busy}
                      checked={requireAuth}
                      onChange={(e) => onUpdateConfig({ requireAuth: e.target.checked })}
                      className="accent-ui-accent cursor-pointer"
                    />
                    <span>Require Auth Header</span>
                  </label>
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    type={showToken || !hasToken ? 'text' : 'password'}
                    readOnly
                    value={tokenValue}
                    className="flex-1 min-w-0 h-[32px] px-2.5 rounded-[4px] bg-ui-canvas border border-ui-border font-mono text-[12px] text-ui-ink"
                  />
                  <button
                    type="button"
                    title={showToken ? 'Hide token' : 'Show token'}
                    onClick={() => setShowToken((v) => !v)}
                    className="h-[32px] w-[32px] inline-flex items-center justify-center rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-ui-secondary cursor-pointer"
                  >
                    {showToken ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => copyText('token', tokenValue)}
                    disabled={!hasToken}
                    title={hasToken ? 'Copy token' : 'Start the server to generate a token'}
                    className="disabled:opacity-40 disabled:cursor-not-allowed h-[32px] px-2.5 inline-flex items-center gap-1 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11px] cursor-pointer"
                  >
                    {copiedKey === 'token' ? <Check className="w-3.5 h-3.5 text-ui-green" /> : <Copy className="w-3.5 h-3.5" />}
                  </button>
                  <button
                    type="button"
                    disabled={!desktopSupported || busy}
                    title="Generate new token"
                    onClick={onRegenerateToken}
                    className="h-[32px] w-[32px] inline-flex items-center justify-center rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover disabled:opacity-45 text-ui-secondary cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="block text-[11px] font-medium text-ui-secondary">
                  Tool Permission Mode
                </span>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={!desktopSupported || busy}
                    onClick={() => onUpdateConfig({ allowWrite: false })}
                    className={`p-2.5 rounded-[5px] border text-left transition-colors cursor-pointer ${
                      !allowWrite
                        ? 'border-ui-accent bg-ui-accent/10 text-ui-ink'
                        : 'border-ui-border bg-ui-canvas text-ui-secondary hover:bg-ui-elevated'
                    }`}
                  >
                    <div className="text-[12px] font-semibold">Read &amp; Send</div>
                    <div className="text-[11px] text-ui-muted mt-0.5">
                      Read collections, env, &amp; send requests.
                    </div>
                  </button>
                  <button
                    type="button"
                    disabled={!desktopSupported || busy}
                    onClick={() => onUpdateConfig({ allowWrite: true })}
                    className={`p-2.5 rounded-[5px] border text-left transition-colors cursor-pointer ${
                      allowWrite
                        ? 'border-ui-accent bg-ui-accent/10 text-ui-ink'
                        : 'border-ui-border bg-ui-canvas text-ui-secondary hover:bg-ui-elevated'
                    }`}
                  >
                    <div className="text-[12px] font-semibold">Full Write</div>
                    <div className="text-[11px] text-ui-muted mt-0.5">
                      Allow AI to create &amp; modify requests/env.
                    </div>
                  </button>
                </div>
              </div>

              <label className="flex items-center gap-2 text-[12px] text-ui-secondary cursor-pointer pt-1">
                <input
                  type="checkbox"
                  disabled={!desktopSupported || busy}
                  checked={status?.maskSecrets ?? true}
                  onChange={(e) => onUpdateConfig({ maskSecrets: e.target.checked })}
                  className="accent-ui-accent cursor-pointer"
                />
                <span>Mask values of Secret variables when read by AI</span>
              </label>
            </section>

            {/* Activity Log Card */}
            <section className="rounded-[8px] border border-ui-border bg-ui-surface overflow-hidden">
              <div className="px-4 py-2.5 border-b border-ui-border flex items-center justify-between">
                <h2 className="text-[13px] font-semibold text-ui-ink flex items-center gap-2">
                  <Activity className="w-4 h-4 text-ui-accent" />
                  Live MCP Activity Log
                </h2>
                {Boolean(status?.logs.length) && (
                  <button
                    type="button"
                    onClick={onClearLogs}
                    className="inline-flex items-center gap-1 px-2 py-1 text-[11px] text-ui-secondary hover:text-ui-danger rounded bg-ui-elevated border border-ui-border cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" /> Clear
                  </button>
                )}
              </div>
              <div className="max-h-[260px] overflow-y-auto divide-y divide-ui-border/70">
                {!status?.logs.length ? (
                  <div className="p-4 text-[12px] text-ui-muted text-center">
                    No MCP activity yet. Start the server then connect Antigravity or click Test Ping.
                  </div>
                ) : (
                  status.logs.map((entry) => (
                    <div key={entry.id} className="px-3.5 py-2 text-[11px] space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className={`px-1.5 py-0.2 rounded font-mono text-[10px] ${
                              entry.ok
                                ? 'bg-ui-green/15 text-ui-green'
                                : 'bg-ui-danger/15 text-ui-danger'
                            }`}
                          >
                            {entry.ok ? 'OK' : 'ERR'}
                          </span>
                          <span className="font-mono font-semibold text-ui-ink truncate">
                            {entry.toolName || entry.method}
                          </span>
                          <span className="font-mono text-[10px] text-ui-muted">
                            [{entry.transport}]
                          </span>
                        </div>
                        <span className="font-mono text-[10px] text-ui-muted shrink-0">
                          {entry.durationMs}ms · {formatClock(entry.timestampMs)}
                        </span>
                      </div>
                      <div className="text-ui-secondary truncate">{entry.detail}</div>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>

          {/* RIGHT COLUMN: Built-in Tutorial & Config Generator */}
          <div className="xl:col-span-7 space-y-4">
            <section className="rounded-[8px] border border-ui-border bg-ui-surface overflow-hidden">
              <div className="px-4 py-3 border-b border-ui-border flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <BookOpen className="w-4 h-4 text-ui-accent" />
                  <h2 className="text-[14px] font-semibold text-ui-ink">
                    MCP Connection Guide (Antigravity &amp; AI Clients)
                  </h2>
                </div>
                <div className="flex items-center gap-1.5 text-[11px] font-mono">
                  <span className={running ? 'text-ui-green' : 'text-ui-muted'}>
                    {running ? '1. Port Ready ✓' : '1. Start MCP'}
                  </span>
                  <span className="text-ui-muted">→</span>
                  <span className="text-ui-secondary">2. Copy Config</span>
                  <span className="text-ui-muted">→</span>
                  <span className="text-ui-secondary">3. Prompt AI</span>
                </div>
              </div>

              {/* Client Selector Tabs */}
              <div className="px-4 pt-3 border-b border-ui-border flex items-center gap-1 overflow-x-auto bg-ui-elevated/35">
                {CLIENT_TABS.map((tab) => {
                  const active = clientTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setClientTab(tab.id)}
                      className={`px-3 py-2 text-[12px] font-medium border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                        active
                          ? 'border-ui-accent text-ui-ink'
                          : 'border-transparent text-ui-secondary hover:text-ui-ink'
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              <div className="p-4 space-y-4">
                {/* Step-by-step instructions per client */}
                <div className="rounded-[6px] border border-ui-border bg-ui-canvas p-3.5 space-y-2 text-[12px] text-ui-secondary leading-relaxed">
                  {clientTab === 'antigravity' && (
                    <ol className="list-decimal pl-5 space-y-1.5">
                      <li>
                        Click <strong className="text-ui-ink">Start MCP Server</strong> above until the status turns green (<span className="font-mono text-ui-green">127.0.0.1:{activePort}</span>).
                      </li>
                      <li>
                        Click <strong className="text-ui-ink">Copy Config</strong> below to copy the MCP JSON config block (URL &amp; Bearer Token are pre-filled automatically).
                      </li>
                      <li>
                        In <strong className="text-ui-ink">Antigravity</strong>, open <strong className="text-ui-ink">MCP Servers → Manage MCP Servers → View raw config</strong> (<span className="font-mono text-ui-ink">mcp_config.json</span>).
                      </li>
                      <li>
                        Paste the <span className="font-mono text-ui-ink">"postdove"</span> entry inside <span className="font-mono text-ui-ink">"mcpServers"</span>, save the file, and click <strong className="text-ui-ink">Refresh</strong>.
                      </li>
                      <li>
                        Verify that PostDove tools (<span className="font-mono text-ui-ink">list_collections</span>, <span className="font-mono text-ui-ink">send_saved_request</span>, etc.) appear active, then send a prompt to Antigravity!
                      </li>
                    </ol>
                  )}
                  {clientTab === 'cursor' && (
                    <ol className="list-decimal pl-5 space-y-1.5">
                      <li>Start the MCP Server in PostDove first.</li>
                      <li>Copy the JSON below into <span className="font-mono text-ui-ink">~/.cursor/mcp.json</span> (global) or <span className="font-mono text-ui-ink">.cursor/mcp.json</span> (per project).</li>
                      <li>Open <strong className="text-ui-ink">Cursor Settings → Tools &amp; MCP</strong> and verify the <span className="font-mono text-ui-ink">postdove</span> server is green.</li>
                    </ol>
                  )}
                  {clientTab === 'claude' && (
                    <ol className="list-decimal pl-5 space-y-1.5">
                      <li>Start the MCP Server in PostDove.</li>
                      <li>Run <span className="font-mono text-ui-ink">claude mcp add ...</span> in your terminal for Claude Code, or copy the JSON block into <span className="font-mono text-ui-ink">claude_desktop_config.json</span>.</li>
                      <li>Restart Claude or run <span className="font-mono text-ui-ink">/mcp</span> to verify connection status.</li>
                    </ol>
                  )}
                  {clientTab === 'vscode' && (
                    <ol className="list-decimal pl-5 space-y-1.5">
                      <li>Start the MCP Server in PostDove.</li>
                      <li>Add the configuration below to <span className="font-mono text-ui-ink">.vscode/mcp.json</span> or User Settings (<span className="font-mono text-ui-ink">mcp.json</span>).</li>
                      <li>Click <strong className="text-ui-ink">Start</strong> on the <span className="font-mono text-ui-ink">postdove</span> server entry in the editor.</li>
                    </ol>
                  )}
                  {clientTab === 'curl' && (
                    <p>
                      Use the cURL commands below to verify the HTTP endpoint and Bearer Token respond properly, or use the <span className="font-mono text-ui-ink">/sse</span> endpoint if your MCP client only supports legacy HTTP+SSE transport.
                    </p>
                  )}
                </div>

                {/* Highlighted Dynamic Snippet */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-ui-muted">
                      Ready-to-Use Config (Port :{activePort})
                    </span>
                    <button
                      type="button"
                      onClick={() => copyText('snippet', configSnippet)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[4px] bg-ui-accent/15 hover:bg-ui-accent/25 border border-ui-accent/35 text-[11px] font-medium text-ui-accent cursor-pointer"
                    >
                      {copiedKey === 'snippet' ? <Check className="w-3.5 h-3.5 text-ui-green" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedKey === 'snippet' ? 'Config Copied!' : 'Copy Config'}
                    </button>
                  </div>
                  <div className="rounded-[6px] border border-ui-border bg-ui-canvas p-3 overflow-x-auto">
                    <HighlightedCodeBlock code={configSnippet} language={snippetLang} />
                  </div>
                </div>

                {/* Copyable Prompt Examples */}
                <div className="space-y-2">
                  <h3 className="text-[12px] font-semibold text-ui-ink">
                    Sample Prompts for Your AI Client
                  </h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {EXAMPLE_PROMPTS.map((prompt, index) => (
                      <button
                        key={index}
                        type="button"
                        onClick={() => copyText(`prompt_${index}`, prompt)}
                        className="group p-2.5 rounded-[5px] border border-ui-border bg-ui-canvas hover:bg-ui-elevated text-left transition-colors cursor-pointer flex items-start justify-between gap-2"
                      >
                        <span className="text-[11.5px] text-ui-secondary group-hover:text-ui-ink leading-snug">
                          “{prompt}”
                        </span>
                        {copiedKey === `prompt_${index}` ? (
                          <Check className="w-3.5 h-3.5 text-ui-green shrink-0 mt-0.5" />
                        ) : (
                          <Copy className="w-3.5 h-3.5 text-ui-muted group-hover:text-ui-ink shrink-0 mt-0.5" />
                        )}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Available Tools Matrix with per-tool ON/OFF switches */}
                {(() => {
                  const disabledSet = new Set(status?.disabledTools ?? DEFAULT_DISABLED_TOOLS);
                  const enabledCount = MCP_TOOLS.filter((t) => !disabledSet.has(t.name)).length;
                  const toggleTool = (toolName: string) => {
                    const next = new Set(disabledSet);
                    if (next.has(toolName)) next.delete(toolName);
                    else next.add(toolName);
                    onUpdateConfig({ disabledTools: Array.from(next) });
                  };
                  return (
                    <div className="space-y-2 pt-1 border-t border-ui-border">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-[12px] font-semibold text-ui-ink flex items-center gap-1.5">
                          <Wrench className="w-3.5 h-3.5 text-ui-accent" />
                          Available MCP Tools ({enabledCount}/{MCP_TOOLS.length} Active)
                        </h3>
                        <div className="flex items-center gap-1.5 text-[10.5px]">
                          <button
                            type="button"
                            disabled={!desktopSupported || busy}
                            onClick={() => onUpdateConfig({ disabledTools: [] })}
                            className="px-2 py-0.5 rounded border border-ui-border bg-ui-elevated hover:bg-ui-hover disabled:opacity-45 text-ui-secondary hover:text-ui-ink cursor-pointer"
                          >
                            Enable All
                          </button>
                          <button
                            type="button"
                            disabled={!desktopSupported || busy}
                            onClick={() => onUpdateConfig({ disabledTools: DEFAULT_DISABLED_TOOLS })}
                            className="px-2 py-0.5 rounded border border-ui-border bg-ui-elevated hover:bg-ui-hover disabled:opacity-45 text-ui-secondary hover:text-ui-ink cursor-pointer"
                          >
                            Default
                          </button>
                          <button
                            type="button"
                            disabled={!desktopSupported || busy}
                            onClick={() =>
                              onUpdateConfig({ disabledTools: MCP_TOOLS.map((t) => t.name) })
                            }
                            className="px-2 py-0.5 rounded border border-ui-border bg-ui-elevated hover:bg-ui-hover disabled:opacity-45 text-ui-secondary hover:text-ui-ink cursor-pointer"
                          >
                            Disable All
                          </button>
                        </div>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
                        {MCP_TOOLS.map((tool) => {
                          const enabled = !disabledSet.has(tool.name);
                          return (
                            <div
                              key={tool.name}
                              className={`px-2.5 py-2 rounded-[4px] border flex items-center justify-between gap-2 transition-colors ${
                                enabled
                                  ? 'border-ui-border bg-ui-canvas'
                                  : 'border-ui-border/50 bg-ui-canvas/45 opacity-65'
                              }`}
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-mono font-medium text-ui-ink truncate">
                                    {tool.name}
                                  </span>
                                  {tool.write && (
                                    <span className="px-1 py-0.2 rounded font-mono text-[9px] bg-ui-amber/15 text-ui-amber shrink-0">
                                      WRITE
                                    </span>
                                  )}
                                </div>
                                <div className="text-[10.5px] text-ui-muted truncate">
                                  {tool.desc}
                                </div>
                              </div>
                              <button
                                type="button"
                                role="switch"
                                aria-checked={enabled}
                                aria-label={`Toggle ${tool.name}`}
                                disabled={!desktopSupported || busy}
                                onClick={() => toggleTool(tool.name)}
                                className={`inline-flex items-center gap-1.5 h-[24px] px-2 rounded-full border font-mono text-[10px] font-semibold transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed shrink-0 ${
                                  enabled
                                    ? 'bg-ui-green/15 border-ui-green/40 text-ui-green hover:bg-ui-green/25'
                                    : 'bg-ui-elevated border-ui-border text-ui-muted hover:text-ui-ink'
                                }`}
                              >
                                <span
                                  className={`w-2 h-2 rounded-full ${
                                    enabled ? 'bg-ui-green' : 'bg-ui-muted'
                                  }`}
                                />
                                {enabled ? 'ON' : 'OFF'}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}

                {/* Default MCP Skill (Read-only, Exportable) */}
                <div className="rounded-[6px] border border-ui-border bg-ui-elevated/40 overflow-hidden">
                  <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 border-b border-ui-border bg-ui-surface/60">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <FileCode2 className="w-3.5 h-3.5 text-ui-accent shrink-0" />
                        <span className="text-[12px] font-semibold text-ui-ink">
                          Default MCP Skill
                        </span>
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-mono text-[9.5px] bg-ui-accent/15 text-ui-accent border border-ui-accent/30">
                          <Lock className="w-2.5 h-2.5" />
                          Default · Read-only
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-ui-secondary">
                        Built-in direction file (<span className="font-mono text-ui-ink">{DEFAULT_MCP_SKILL.filename}</span>) for AI agents using PostDove via MCP. Export and place at <span className="font-mono text-ui-ink">{DEFAULT_MCP_SKILL.recommendedPath}</span>.
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => copyText('default-mcp-skill', defaultSkillMarkdown)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11px] font-medium text-ui-ink cursor-pointer"
                      >
                        {copiedKey === 'default-mcp-skill' ? (
                          <>
                            <Check className="w-3 h-3 text-ui-green" />
                            <span className="text-ui-green">Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            <span>Copy SKILL.md</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={handleExportDefaultSkill}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[4px] border border-ui-accent/40 bg-ui-accent/15 hover:bg-ui-accent/25 text-[11px] font-medium text-ui-accent cursor-pointer"
                      >
                        <Download className="w-3 h-3" />
                        <span>Export SKILL.md</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setSkillExpanded((v) => !v)}
                        className="px-2 py-1 rounded-[4px] border border-ui-border bg-ui-canvas hover:bg-ui-hover text-[11px] text-ui-secondary hover:text-ui-ink cursor-pointer"
                      >
                        {skillExpanded ? 'Hide' : 'Preview'}
                      </button>
                    </div>
                  </div>
                  {skillExpanded && (
                    <pre className="max-h-[260px] overflow-auto p-3 text-[11px] leading-relaxed font-mono text-ui-secondary bg-ui-canvas whitespace-pre-wrap select-text">
                      {defaultSkillMarkdown}
                    </pre>
                  )}
                </div>

                {/* Troubleshooting */}
                <div className="rounded-[6px] border border-ui-border bg-ui-elevated/40 p-3 text-[11.5px] text-ui-secondary space-y-1">
                  <div className="font-semibold text-ui-ink">Quick Troubleshooting</div>
                  <ul className="list-disc pl-4 space-y-0.5">
                    <li><strong className="text-ui-ink">401 Unauthorized:</strong> Make sure the <span className="font-mono">Authorization: Bearer ...</span> header matches the latest token (or disable Require Auth Header for local debugging).</li>
                    <li><strong className="text-ui-ink">Port conflict:</strong> Change the port in the left panel (e.g. <span className="font-mono">46331</span>) or enable <em>Auto-fallback</em>, then copy the updated config with the new port.</li>
                    <li><strong className="text-ui-ink">Tools not showing in AI client:</strong> Click Refresh/Restart MCP in your client after starting the server in PostDove.</li>
                  </ul>
                </div>
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
