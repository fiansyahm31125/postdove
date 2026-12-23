const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-access-token',
  'api-key',
  'apikey',
]);

const SENSITIVE_TEXT_PATTERNS: Array<[RegExp, string]> = [
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, '$1[REDACTED]'],
  [/("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret|client_secret)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2'],
  [/(AIza)[0-9A-Za-z\-_]{20,}/g, '$1[REDACTED]'],
  [/(GOCSPX-)[0-9A-Za-z\-_]{10,}/g, '$1[REDACTED]'],
];

export function redactTextSecrets(input: string): string {
  if (!input) return input;
  let output = input;
  for (const [pattern, replacement] of SENSITIVE_TEXT_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

export function redactHeaders(headers: Readonly<Record<string, string>> | undefined): Record<string, string> {
  if (!headers) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    result[key] = SENSITIVE_HEADER_KEYS.has(key.toLowerCase()) ? '[REDACTED]' : redactTextSecrets(value);
  }
  return result;
}
