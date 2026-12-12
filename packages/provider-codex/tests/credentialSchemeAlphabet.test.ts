import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';

for (const [name, genuine] of [
  ['Signature', true], ['sIGNATURE', true], ['ſignature', false], ['PrivateToKen', false],
  ['Signatures', false], ['Bearerx', false],
] as const) {
  test('HTTP scheme alphabet / ' + name, async () => {
    const value = name + ' 7xy';
    const messages = ['7x is an ordinary label.', 'Memo=' + value + '.'];
    assert.deepEqual(await publishedMessageBatch({}, { OPENAI_API_KEY: value }, messages),
      [genuine ? '[REDACTED] is an ordinary label.' : messages[0], 'Memo=[REDACTED].']);
  });
}
