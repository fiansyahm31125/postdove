import test from 'node:test';
import assert from 'node:assert/strict';

function redactTextSecrets(input) {
  if (!input) return input;
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, '$1[REDACTED]')
    .replace(/("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret|client_secret)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2');
}

test('redactTextSecrets masks bearer tokens and JSON secrets without dropping structure', () => {
  const sample = 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload {"apiKey":"sk-1234567890","password":"pw"}';
  const redacted = redactTextSecrets(sample);
  assert.equal(redacted.includes('eyJhbGciOiJIUzI1NiJ9'), false);
  assert.equal(redacted.includes('sk-1234567890'), false);
  assert.equal(redacted.includes('"pw"'), false);
  assert.equal(redacted.includes('Bearer [REDACTED]'), true);
  assert.equal(redacted.includes('"apiKey":"[REDACTED]"'), true);
  assert.equal(redacted.includes('"password":"[REDACTED]"'), true);
});
