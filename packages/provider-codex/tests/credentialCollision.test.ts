import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';

const raw = 'Signature%207xy';
const key = { OPENAI_API_KEY: raw };
// The HTTP path admits the decoded proxy reading and prevents Rama from treating it as an authority.
const proxy = { HTTPS_PROXY: 'http://fixture:' + raw + '@127.1/route' };

for (const [label, variables, expected] of [
  ['opaque key', key, 'Memo=[REDACTED]'],
  ['encoded scheme', proxy, 'Memo=Signature'],
  ['both credentials', { ...key, ...proxy }, 'Memo=[REDACTED]'],
] as const) {
  test(label, async () => {
    assert.deepEqual(await publishedMessageBatch({}, variables, ['Memo=Signature', 'Memo=' + raw + '.']),
      [expected, 'Memo=[REDACTED].']);
  });
}

test('an opaque key learned after a scheme protects its shared JSON spelling', async () => {
  const decoded = 'Signature\t7xy';
  const key = { OPENAI_API_KEY: String.raw`Signature\t7xy` };
  const text = ['Memo=Signature', 'Memo=Signature\t7', 'Memo=Signature\t7x'];
  assert.deepEqual(await publishedMessageBatch({}, key, text, {}, [decoded]),
    ['Memo=[REDACTED]', 'Memo=Signature\t7', 'Memo=[REDACTED]']);
});
