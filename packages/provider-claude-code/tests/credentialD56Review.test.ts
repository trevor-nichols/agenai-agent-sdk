import assert from 'node:assert/strict';
import test from 'node:test';

import { createClaudeCodeRedactor } from '../src/node/credentialText.js';
import {
  claudeCodeHeaderMapSecrets as custom, claudeCodeOtelHeaderSecrets as otlp, claudeCodeStoredHeaderSecrets as google,
  type ClaudeCodeLearnedValue, type ClaudeCodeProtection,
} from '../src/node/credentialVariables.js';
import { expectedValue } from './support/credentialOracle.js';

const sample = 'test-value-0000/a';
const template = 'prefix-${X:-' + sample + '}';
const token = 'keyId=xx';
const signature = 'Signature ' + token;
const typed = (text: string, tokenStart: number): ClaudeCodeProtection => ({ text, tokenStart, tokenEnd: text.length });
const opaque = 'Api-Token inventory';
const longFirst = 'test-value-0000-first Negotiate';

const rows: readonly [string, readonly ClaudeCodeLearnedValue[], readonly ClaudeCodeProtection[]][] = [
  ['custom mixed default', custom('X-Api-Key: ' + template), [template, sample]],
  ['OTLP mixed default', otlp('X-Api-Key=' + encodeURIComponent(template)), [template, sample, encodeURIComponent(template), encodeURIComponent(sample)]],
  ['credential name and an opaque first word', custom('X-Auth-Mode: ' + opaque), [opaque]],
  ['Google long first word', google('Authorization', longFirst), [longFirst, 'test-value-0000-first']],
  ['Google scheme', google('Authorization', signature), [typed(signature, 10), token]],
  ['custom scheme', custom('Authorization: ' + signature), [typed(signature, 10), token]],
  ['OTLP scheme', otlp('Authorization=' + encodeURIComponent(signature)), [typed(signature, 10), token,
    typed(encodeURIComponent(signature), 12), encodeURIComponent(token)]],
];

for (const [name, learned, expected] of rows) {
  test(`${name} agrees with D56 at every substring and continuation boundary`, () => {
    const guard = createClaudeCodeRedactor(learned);
    const probes = new Set<string>();
    for (const entry of expected) {
      const text = typeof entry === 'string' ? entry : entry.text;
      for (let start = 0; start < text.length; start += 1) {
        for (let end = start + 1; end <= text.length; end += 1) {
          const slice = text.slice(start, end);
          for (const probe of [slice, slice + '!', '!' + slice, '!' + slice + '!']) probes.add(probe);
        }
      }
    }
    for (const text of probes) assert.equal(guard.redactValue(text), expectedValue(expected, text), JSON.stringify(text));
  });
}
