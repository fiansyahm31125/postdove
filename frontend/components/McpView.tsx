import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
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
  { id: 'curl', label: 'Uji cURL & SSE' },
];

const EXAMPLE_PROMPTS = [
  'Lihat semua koleksi dan daftar endpoint yang ada di PostDove.',
  'Periksa detail request beserta environment aktif di PostDove (jangan tampilkan secret).',
  'Jalankan request yang paling relevan di PostDove lalu ringkas status HTTP dan payload responsenya.',
  'Bandingkan respons endpoint saat ini dengan skema JSON yang diharapkan.',
];

const MCP_TOOLS: Array<{ name: string; desc: string; write: boolean }> = [
  { name: 'list_collections', desc: 'Daftar koleksi & folder aktif', write: false },
  { name: 'list_requests', desc: 'Cari request berdasarkan nama/URL/method', write: false },
  { name: 'get_request', desc: 'Inspeksi detail headers, params, body, scripts', write: false },
  { name: 'list_environments', desc: 'Lihat daftar environment & variables', write: false },
  { name: 'list_scenarios', desc: 'Lihat daftar skenario TestRail (role, email, password, QA)', write: false },
  { name: 'send_saved_request', desc: 'Jalankan request tersimpan + env aktif', write: false },
  { name: 'send_http_request', desc: 'Kirim HTTP request ad-hoc langsung', write: false },
  { name: 'create_collection', desc: 'Buat koleksi atau subfolder baru di PostDove', write: true },
  { name: 'rename_collection', desc: 'Ganti nama koleksi atau subfolder di PostDove', write: true },
  { name: 'delete_collection', desc: 'Hapus koleksi atau subfolder (beserta isi di dalamnya)', write: true },
  { name: 'create_request', desc: 'Buat request baru ke koleksi PostDove', write: true },
  { name: 'update_request', desc: 'Ubah URL/headers/body request tersimpan', write: true },
  { name: 'delete_request', desc: 'Hapus request tersimpan dari koleksi', write: true },
  { name: 'create_environment', desc: 'Buat environment baru beserta variable awal', write: true },
  { name: 'set_environment_variable', desc: 'Simpan variable/token ke environment', write: true },
  { name: 'delete_environment_variable', desc: 'Hapus variable dari environment', write: true },
  { name: 'create_scenario', desc: 'Tambah skenario test (role, variables, QA sheet)', write: true },
  { name: 'update_scenario', desc: 'Ubah skenario test, hasil QA, atau variabelnya', write: true },
  { name: 'delete_scenario', desc: 'Hapus skenario test dari TestRail', write: true },
  { name: 'attach_scenario_image', desc: 'Lampirkan gambar Before/After (Playwright) ke skenario', write: true },
  { name: 'delete_scenario_image', desc: 'Hapus gambar Before/After dari skenario', write: true },
  { name: 'attach_scenario_attachment', desc: 'Upload file (PDF/CSV/log/dll) atau link attachment ke skenario', write: true },
  { name: 'delete_scenario_attachment', desc: 'Hapus file atau link attachment dari skenario', write: true },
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

  useEffect(() => {
    if (status?.preferredPort) {
      setPortInput(String(status.preferredPort));
    }
  }, [status?.preferredPort]);

  const activePort = status?.port ?? status?.preferredPort ?? 46330;
  const endpointUrl = status?.endpointUrl ?? `http://127.0.0.1:${activePort}/mcp`;
  const sseUrl = status?.sseUrl ?? `http://127.0.0.1:${activePort}/sse`;
  const tokenValue = status?.token || 'pd_mcp_generate_on_start';
  const requireAuth = status?.requireAuth ?? true;
  const running = Boolean(status?.running);
  const allowWrite = Boolean(status?.allowWrite);

  function copyText(key: string, text: string) {
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr));
    }, 1800);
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
      return `# Opsi 1: Claude Code CLI (Streamable HTTP)
claude mcp add --transport http postdove ${endpointUrl}${
        requireAuth ? ` --header "Authorization: Bearer ${tokenValue}"` : ''
      }

# Opsi 2: JSON Config (mcpServers)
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

    return `# 1. Cek health endpoint
curl.exe -s http://127.0.0.1:${activePort}/health

# 2. Handshake initialize + list tools (Streamable HTTP)
curl.exe -s -X POST ${endpointUrl} \\
  -H "Content-Type: application/json" \\${
    requireAuth ? `\n  -H "Authorization: Bearer ${tokenValue}" \\` : ''
  }
  -d "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":1,\\"method\\":\\"tools/list\\",\\"params\\":{}}"

# 3. Legacy SSE Endpoint (untuk client MCP lama)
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
              Aktifkan MCP Server agar AI agent seperti Antigravity, Cursor, atau Claude dapat membaca koleksi ({workspaceCounts.folders} folder, {workspaceCounts.requests} request), memakai environment <span className="font-mono text-ui-ink">{workspaceCounts.activeEnvName}</span>, dan mengeksekusi request langsung lewat PostDove.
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
              {running ? 'Matikan MCP Server' : 'Aktifkan MCP Server'}
            </button>
          </div>
        </section>

        {!desktopSupported && (
          <div className="rounded-[6px] border border-ui-amber/40 bg-ui-amber/10 px-4 py-3 text-[12px] text-ui-ink flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-ui-amber shrink-0 mt-0.5" />
            <div>
              <strong>Mode Web Browser:</strong> Membuka port TCP lokal hanya tersedia di aplikasi desktop{' '}
              <span className="font-mono">postdove-desktop.exe</span>. Anda masih dapat melihat tutorial konfigurasinya di bawah ini.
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
                  Streamable HTTP Endpoint (Rekomendasi Antigravity & Modern MCP)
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
                    <span>Auto-start saat PostDove dibuka</span>
                  </label>
                  <label className="flex items-center gap-2 text-[12px] text-ui-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={!desktopSupported || busy}
                      checked={status?.autoFallbackPort ?? true}
                      onChange={(e) => onUpdateConfig({ autoFallbackPort: e.target.checked })}
                      className="accent-ui-accent cursor-pointer"
                    />
                    <span>Auto-fallback jika port dipakai</span>
                  </label>
                </div>
              </div>
            </section>

            {/* Security & Permissions Card */}
            <section className="rounded-[8px] border border-ui-border bg-ui-surface p-4 space-y-3.5">
              <div className="flex items-center justify-between">
                <h2 className="text-[13px] font-semibold text-ui-ink flex items-center gap-2">
                  <Shield className="w-4 h-4 text-ui-accent" />
                  Keamanan & Izin Akses AI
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
                    <span>Wajibkan Auth Header</span>
                  </label>
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    type={showToken ? 'text' : 'password'}
                    readOnly
                    value={tokenValue}
                    className="flex-1 min-w-0 h-[32px] px-2.5 rounded-[4px] bg-ui-canvas border border-ui-border font-mono text-[12px] text-ui-ink"
                  />
                  <button
                    type="button"
                    title={showToken ? 'Sembunyikan token' : 'Tampilkan token'}
                    onClick={() => setShowToken((v) => !v)}
                    className="h-[32px] w-[32px] inline-flex items-center justify-center rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-ui-secondary cursor-pointer"
                  >
                    {showToken ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => copyText('token', tokenValue)}
                    className="h-[32px] px-2.5 inline-flex items-center gap-1 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11px] cursor-pointer"
                  >
                    {copiedKey === 'token' ? <Check className="w-3.5 h-3.5 text-ui-green" /> : <Copy className="w-3.5 h-3.5" />}
                  </button>
                  <button
                    type="button"
                    disabled={!desktopSupported || busy}
                    title="Buat ulang token baru"
                    onClick={onRegenerateToken}
                    className="h-[32px] w-[32px] inline-flex items-center justify-center rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover disabled:opacity-45 text-ui-secondary cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="block text-[11px] font-medium text-ui-secondary">
                  Mode Izin Tool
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
                      Baca koleksi, env, &amp; kirim request.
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
                      Izinkan AI buat &amp; ubah request/env.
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
                <span>Masking nilai variable bertanda Secret saat dibaca AI</span>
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
                    Belum ada aktivitas MCP. Aktifkan server lalu hubungkan Antigravity atau klik Test Ping.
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
                    Tutorial Koneksi MCP (Antigravity &amp; AI Client)
                  </h2>
                </div>
                <div className="flex items-center gap-1.5 text-[11px] font-mono">
                  <span className={running ? 'text-ui-green' : 'text-ui-muted'}>
                    {running ? '1. Port Ready ✓' : '1. Aktifkan MCP'}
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
                        Klik tombol <strong className="text-ui-ink">Aktifkan MCP Server</strong> di atas kanan/kiri hingga status berubah menjadi hijau (<span className="font-mono text-ui-green">127.0.0.1:{activePort}</span>).
                      </li>
                      <li>
                        Klik <strong className="text-ui-ink">Copy Config</strong> di bawah untuk menyalin blok JSON konfigurasi MCP (URL &amp; Bearer Token sudah otomatis terisi).
                      </li>
                      <li>
                        Di aplikasi <strong className="text-ui-ink">Antigravity</strong>, buka menu <strong className="text-ui-ink">MCP Servers → Manage MCP Servers → View raw config</strong> (<span className="font-mono text-ui-ink">mcp_config.json</span>).
                      </li>
                      <li>
                        Tempel konfigurasi <span className="font-mono text-ui-ink">"postdove"</span> di dalam <span className="font-mono text-ui-ink">"mcpServers"</span>, simpan file, lalu klik <strong className="text-ui-ink">Refresh</strong>.
                      </li>
                      <li>
                        Pastikan daftar tool PostDove (<span className="font-mono text-ui-ink">list_collections</span>, <span className="font-mono text-ui-ink">send_saved_request</span>, dll.) muncul aktif, lalu coba kirim prompt ke Antigravity!
                      </li>
                    </ol>
                  )}
                  {clientTab === 'cursor' && (
                    <ol className="list-decimal pl-5 space-y-1.5">
                      <li>Aktifkan MCP Server di PostDove terlebih dahulu.</li>
                      <li>Salin JSON di bawah ke <span className="font-mono text-ui-ink">~/.cursor/mcp.json</span> (global) atau <span className="font-mono text-ui-ink">.cursor/mcp.json</span> (per project).</li>
                      <li>Buka <strong className="text-ui-ink">Cursor Settings → Tools &amp; MCP</strong> lalu pastikan status server <span className="font-mono text-ui-ink">postdove</span> menyala hijau.</li>
                    </ol>
                  )}
                  {clientTab === 'claude' && (
                    <ol className="list-decimal pl-5 space-y-1.5">
                      <li>Aktifkan MCP Server di PostDove.</li>
                      <li>Jalankan perintah <span className="font-mono text-ui-ink">claude mcp add ...</span> di terminal untuk Claude Code, atau salin blok JSON ke <span className="font-mono text-ui-ink">claude_desktop_config.json</span>.</li>
                      <li>Restart Claude atau jalankan <span className="font-mono text-ui-ink">/mcp</span> untuk verifikasi status koneksi.</li>
                    </ol>
                  )}
                  {clientTab === 'vscode' && (
                    <ol className="list-decimal pl-5 space-y-1.5">
                      <li>Aktifkan MCP Server di PostDove.</li>
                      <li>Tambahkan konfigurasi di bawah ke <span className="font-mono text-ui-ink">.vscode/mcp.json</span> atau User Settings (<span className="font-mono text-ui-ink">mcp.json</span>).</li>
                      <li>Klik <strong className="text-ui-ink">Start</strong> pada definisi server <span className="font-mono text-ui-ink">postdove</span> di editor.</li>
                    </ol>
                  )}
                  {clientTab === 'curl' && (
                    <p>
                      Gunakan perintah cURL di bawah untuk memastikan endpoint HTTP dan Bearer Token merespons dengan benar, atau pakai endpoint <span className="font-mono text-ui-ink">/sse</span> jika client MCP Anda hanya mendukung transport HTTP+SSE lama.
                    </p>
                  )}
                </div>

                {/* Highlighted Dynamic Snippet */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-ui-muted">
                      Konfigurasi Siap Pakai (Port :{activePort})
                    </span>
                    <button
                      type="button"
                      onClick={() => copyText('snippet', configSnippet)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[4px] bg-ui-accent/15 hover:bg-ui-accent/25 border border-ui-accent/35 text-[11px] font-medium text-ui-accent cursor-pointer"
                    >
                      {copiedKey === 'snippet' ? <Check className="w-3.5 h-3.5 text-ui-green" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedKey === 'snippet' ? 'Config Disalin!' : 'Copy Config'}
                    </button>
                  </div>
                  <div className="rounded-[6px] border border-ui-border bg-ui-canvas p-3 overflow-x-auto">
                    <HighlightedCodeBlock code={configSnippet} language={snippetLang} />
                  </div>
                </div>

                {/* Copyable Prompt Examples */}
                <div className="space-y-2">
                  <h3 className="text-[12px] font-semibold text-ui-ink">
                    Contoh Prompt Uji Coba untuk AI Client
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
                          Daftar MCP Tools ({enabledCount}/{MCP_TOOLS.length} Aktif)
                        </h3>
                        <div className="flex items-center gap-1.5 text-[10.5px]">
                          <button
                            type="button"
                            disabled={!desktopSupported || busy}
                            onClick={() => onUpdateConfig({ disabledTools: [] })}
                            className="px-2 py-0.5 rounded border border-ui-border bg-ui-elevated hover:bg-ui-hover disabled:opacity-45 text-ui-secondary hover:text-ui-ink cursor-pointer"
                          >
                            ON Semua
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
                            OFF Semua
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

                {/* Troubleshooting */}
                <div className="rounded-[6px] border border-ui-border bg-ui-elevated/40 p-3 text-[11.5px] text-ui-secondary space-y-1">
                  <div className="font-semibold text-ui-ink">Troubleshooting Cepat</div>
                  <ul className="list-disc pl-4 space-y-0.5">
                    <li><strong className="text-ui-ink">401 Unauthorized:</strong> Pastikan header <span className="font-mono">Authorization: Bearer ...</span> sama persis dengan token terbaru (atau matikan opsi wajib auth untuk debug lokal).</li>
                    <li><strong className="text-ui-ink">Port bentrok:</strong> Ubah port di panel kiri (mis. <span className="font-mono">46331</span>) atau aktifkan <em>Auto-fallback</em>, lalu salin ulang config karena nomor port berubah.</li>
                    <li><strong className="text-ui-ink">Tool belum muncul di AI client:</strong> Klik tombol Refresh/Restart MCP di client setelah mengaktifkan server di PostDove.</li>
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
