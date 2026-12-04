import type { ApiEnvironment } from '../types/api';

export interface ScriptHttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface ScriptHttpResponse {
  status: number;
  statusText?: string;
  headers: Record<string, string>;
  body: string;
  error?: string;
}

export interface ScriptRunResult {
  changes: Map<string, string>;
  logs: string[];
}

export const DEFAULT_PRE_REQUEST_SCRIPT = `// Default Pre-request Script
// Menyiapkan nilai dinamis pada Collection / Environment aktif sebelum request dikirim.
const now = new Date();
const today = now.toISOString().slice(0, 10);
if (pw.env.hasScope) {
  pw.env.set("timestamp", String(Math.floor(now.getTime() / 1000)));
  if (!pw.env.get("endDate")) pw.env.set("endDate", today);
}
const token = pw.env.get("token") || pw.env.get("accessToken");
console.log("Pre-request ready", { hasToken: Boolean(token), endDate: pw.env.get("endDate") || today });`;

export const DEFAULT_POST_REQUEST_SCRIPT = `// Default Post-request Script
// Memeriksa respons dan otomatis menyimpan token / UUID hasil operasi ke variabel aktif.
console.log("Post-request status:", pw.response.status);
try {
  const res = pw.response.json();
  const nextToken = res?.data?.token ?? res?.token;
  if (nextToken && pw.env.hasScope) pw.env.set("token", nextToken);
  const topicUuid = res?.data?.topic_uuid ?? res?.data?.uuid ?? res?.topic_uuid;
  if (topicUuid && pw.env.hasScope) pw.env.set("crudTopicUuid", topicUuid);
  const keywordUuid = res?.data?.keyword_uuid ?? res?.keyword_uuid;
  if (keywordUuid && pw.env.hasScope) pw.env.set("crudKeywordUuid", keywordUuid);
} catch {
  // Lewati jika respons bukan JSON
}`;

export const VOC_PRE_REQUEST_EXAMPLE = `// Contoh Pre-request Script — Voice Of Customer
// 1. Pastikan rentang tanggal & timezone terisi otomatis jika masih kosong
const now = new Date();
const endDate = now.toISOString().slice(0, 10);
const weekAgo = new Date(now.getTime() - 7 * 86400000).toISOString().slice(0, 10);

if (pw.env.hasScope) {
  pw.env.set("timestamp", String(Math.floor(now.getTime() / 1000)));
  if (!pw.env.get("startDate")) pw.env.set("startDate", weekAgo);
  if (!pw.env.get("endDate")) pw.env.set("endDate", endDate);
  if (!pw.env.get("utc")) pw.env.set("utc", "7");
}

// 2. Cek token Bearer sebelum request dikirim
const token = pw.env.get("token");
console.log("VoC Pre-request:", {
  baseUrl: pw.env.get("baseUrl"),
  startDate: pw.env.get("startDate"),
  endDate: pw.env.get("endDate"),
  utc: pw.env.get("utc"),
  hasToken: Boolean(token),
});`;

export const VOC_POST_REQUEST_EXAMPLE = `// Contoh Post-request Script — Voice Of Customer
// Simpan topic_uuid / keyword_uuid / token dari respons API ke variabel Collection
console.log("VoC Response status:", pw.response.status);
const res = pw.response.json();
if (res?.data?.token && pw.env.hasScope) {
  pw.env.set("token", res.data.token);
}
if (res?.data?.topic_uuid && pw.env.hasScope) {
  pw.env.set("crudTopicUuid", res.data.topic_uuid);
  console.log("Saved crudTopicUuid:", res.data.topic_uuid);
}
if (res?.data?.keyword_uuid && pw.env.hasScope) {
  pw.env.set("crudKeywordUuid", res.data.keyword_uuid);
  console.log("Saved crudKeywordUuid:", res.data.keyword_uuid);
}`;

export interface RunScriptOptions {
  request?: ScriptHttpRequest;
  hasScope?: boolean;
  onHttpRequest?: (request: ScriptHttpRequest) => Promise<ScriptHttpResponse>;
}

export async function runRequestScript(
  script: string | undefined,
  environment: ApiEnvironment | undefined,
  response?: { body: string; status: number; headers: Record<string, string> },
  options?: RunScriptOptions
): Promise<ScriptRunResult> {
  if (!script?.trim()) return { changes: new Map<string, string>(), logs: [] };
  const hasScope = options?.hasScope ?? Boolean(environment);
  const workerSource = `
    let httpSeq = 0;
    const pendingHttp = new Map();
    self.onmessage = async ({ data }) => {
      if (data.type === 'http_result') {
        const entry = pendingHttp.get(data.id);
        if (entry) {
          pendingHttp.delete(data.id);
          if (data.error) entry.reject(new Error(data.error));
          else entry.resolve(data.response);
        }
        return;
      }
      const values = new Map(data.values);
      const changes = [];
      const logs = [];
      const formatArg = (arg) => {
        if (typeof arg === 'string') return arg;
        try { return JSON.stringify(arg); } catch { return String(arg); }
      };
      const consoleProxy = {
        log: (...args) => logs.push(args.map(formatArg).join(' ')),
        warn: (...args) => logs.push('[warn] ' + args.map(formatArg).join(' ')),
        error: (...args) => logs.push('[error] ' + args.map(formatArg).join(' ')),
      };
      const envApi = {
        hasScope: Boolean(data.hasScope),
        get: key => values.get(String(key)),
        set: (key, value) => {
          key = String(key);
          value = String(value);
          values.set(key, value);
          changes.push([key, value]);
        },
        all: () => Object.fromEntries(values.entries()),
      };
      const responseApi = data.response ? {
        ...data.response,
        code: data.response.status,
        text: () => String(data.response.body || ''),
        json: () => JSON.parse(data.response.body || 'null'),
      } : undefined;
      const pw = {
        env: envApi,
        request: data.request || null,
        response: responseApi,
        assert: (condition, message) => {
          if (!condition) throw new Error(message || 'Assertion failed.');
        },
        sendRequest: (req) => new Promise((resolve, reject) => {
          const id = ++httpSeq;
          pendingHttp.set(id, { resolve, reject });
          self.postMessage({ type: 'http', id, request: req });
        }),
      };
      const pm = {
        environment: envApi,
        collectionVariables: envApi,
        variables: envApi,
        request: data.request || null,
        response: responseApi,
        test: (name, fn) => {
          try {
            fn();
            logs.push('[PASS] ' + name);
          } catch (err) {
            logs.push('[FAIL] ' + name + ': ' + String(err));
            throw err;
          }
        },
        sendRequest: pw.sendRequest,
      };
      try {
        const run = new Function('pw', 'pm', 'console', '"use strict"; return (async () => {\\n' + data.script + '\\n})();');
        await run(pw, pm, consoleProxy);
        self.postMessage({ type: 'done', changes, logs });
      } catch (error) {
        self.postMessage({ type: 'error', error: String(error), logs });
      }
    };
  `;
  const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  const worker = new Worker(url);
  try {
    return await new Promise<ScriptRunResult>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('Script exceeded the 5 second limit.')), 5000);
      worker.onmessage = async (event) => {
        const msg = event.data;
        if (msg?.type === 'http') {
          if (!options?.onHttpRequest) {
            worker.postMessage({ type: 'http_result', id: msg.id, error: 'HTTP bridge is unavailable.' });
            return;
          }
          try {
            const r = msg.request || {};
            const res = await options.onHttpRequest({
              method: String(r.method || 'GET').toUpperCase(),
              url: String(r.url || ''),
              headers: typeof r.headers === 'object' && r.headers ? r.headers : {},
              body: typeof r.body === 'string' ? r.body : (r.body ? JSON.stringify(r.body) : ''),
            });
            worker.postMessage({ type: 'http_result', id: msg.id, response: res });
          } catch (error) {
            worker.postMessage({ type: 'http_result', id: msg.id, error: String(error) });
          }
          return;
        }
        clearTimeout(timer);
        if (msg?.type === 'error' || msg?.error) {
          reject(new Error(msg.error));
        } else {
          resolve({
            changes: new Map<string, string>(msg.changes ?? []),
            logs: Array.isArray(msg.logs) ? msg.logs : [],
          });
        }
      };
      worker.onerror = (event) => {
        clearTimeout(timer);
        reject(new Error(event.message || 'Script execution failed.'));
      };
      worker.postMessage({
        type: 'run',
        script,
        response,
        request: options?.request,
        hasScope,
        values:
          environment?.variables
            .filter((variable) => variable.enabled)
            .map((variable) => [variable.key, variable.currentValue ?? variable.initialValue ?? '']) ?? [],
      });
    });
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
  }
}
