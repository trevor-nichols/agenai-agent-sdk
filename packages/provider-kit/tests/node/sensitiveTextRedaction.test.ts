// ------------------------------------------------------------------------------------------------
//                sensitiveTextRedaction.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import test from 'node:test';

import {
  HOST_SENSITIVE_TEXT_REDACTION_LIMITS,
  redactHostSensitiveText,
} from '../../src/node/index.js';

import { SENSITIVE_FIXTURES } from '../fixtures/sensitiveText.js';

test('generic redaction removes every marker in the shared credential vocabulary', () => {
  for (const fixture of SENSITIVE_FIXTURES) {
    const redacted = redactHostSensitiveText(fixture.value);
    for (const forbidden of fixture.forbidden) {
      assert.equal(redacted.includes(forbidden), false, fixture.label);
    }
    assert.notEqual(redacted, fixture.value);
  }
});

test('exact redaction is literal, normalized, longest-first, repeated, and bounded', () => {
  const decomposed = 'cafe\u0301-canary-0017';
  const composed = 'café-canary-0017';
  const redacted = redactHostSensitiveText(
    `a+b?-long a+b? a+b?-long ${decomposed} [redacted] id`,
    ['a+b?', 'a+b?-long', composed, '[redacted]', 'id', ''],
  );
  assert.equal(redacted, '[redacted] [redacted] [redacted] [redacted] [redacted] id');

  assert.equal(
    redactHostSensitiveText('ordinary', Array.from({ length: 65 }, (_, index) => `value-${index}`)),
    '[redacted]',
  );
  assert.equal(
    redactHostSensitiveText('x'.repeat(HOST_SENSITIVE_TEXT_REDACTION_LIMITS.maximumInputBytes + 1)),
    '[redacted]',
  );
});

test('an assignment whose value is already redacted keeps one placeholder and the surrounding text', () => {
  assert.equal(
    redactHostSensitiveText('API_KEY=sk-live-abcdefghijklmnop', ['sk-live-abcdefghijklmnop']),
    'API_KEY=[redacted]',
  );
  assert.equal(redactHostSensitiveText('see [token=abc123]'), 'see [token=[redacted]]');
});

test('ordinary diagnostics remain readable and avoid broad opaque-ID false positives', () => {
  const ordinary = [
    'request id req_1234567890',
    '2026-08-17T12:00:00Z',
    'model=gpt-5.6-codex',
    'token usage is 42',
    'source packages/example/src/index.ts',
    'https://docs.example.invalid/models?id=ordinary',
    'short exact id',
  ].join(' | ');
  assert.equal(redactHostSensitiveText(ordinary, ['id', '-']), ordinary);
});
