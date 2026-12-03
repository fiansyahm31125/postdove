import type { ApiEnvironment } from '../types/api';

export async function runRequestScript(script: string | undefined, environment: ApiEnvironment | undefined, response?: { body: string; status: number; headers: Record<string, string> }) {
  if (!script?.trim()) return new Map<string, string>();
  const workerSource = `
    self.onmessage = async ({ data }) => {
      const values = new Map(data.values);
      const changes = [];
      const pw = {
        env: {
          get: key => values.get(String(key)),
          set: (key, value) => { key = String(key); value = String(value); values.set(key, value); changes.push([key, value]); },
        },
        response: data.response,
      };
      try {
        const run = new Function('pw', '"use strict"; return (async () => {\\n' + data.script + '\\n})();');
        await run(pw);
        self.postMessage({ changes });
      } catch (error) {
        self.postMessage({ error: String(error) });
      }
    };
  `;
  const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  const worker = new Worker(url);
  try {
    return await new Promise<Map<string, string>>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('Script exceeded the 5 second limit.')), 5000);
      worker.onmessage = event => {
        clearTimeout(timer);
        if (event.data.error) reject(new Error(event.data.error));
        else resolve(new Map(event.data.changes));
      };
      worker.onerror = event => {
        clearTimeout(timer);
        reject(new Error(event.message || 'Script execution failed.'));
      };
      worker.postMessage({
        script, response,
        values: environment?.variables.filter(variable => variable.enabled).map(variable => [variable.key, variable.currentValue]) ?? [],
      });
    });
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
  }
}
