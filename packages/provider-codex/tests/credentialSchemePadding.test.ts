import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { CREDENTIAL_MATRIX_ROUTES } from './support/credentialSourceFixtures.js';

const cases = CREDENTIAL_MATRIX_ROUTES.filter(({ key, label }) =>
  key === 'nativeVariable' && label === 'OPENAI_API_KEY' ||
  key === 'proxyPassword' && label === 'HTTPS_PROXY' ||
  key === 'authStore' && label === 'OpenAI API key' ||
  key === 'application' && label === 'explicit extra secret');

for (const { key, label, build } of cases) {
  for (const [padding, description] of [['\u0085', 'U+0085'], ['\u00a0', 'U+00A0'], [' ', 'ASCII space']] as const) {
    test(label + ' / ' + description, async (t) => {
      const text = padding + 'Signature 7xy' + padding;
      const fixture = await build(t, { text, name: 'FIXTURE_TOKEN', render: (value) => value,
        wire: key === 'proxyPassword' ? encodeURIComponent : (value) => value });
      const messages = ['Memo=Signature', 'Memo=Signature 7', 'Memo=Signature 7x', 'Memo=Signature 7xy.'];
      assert.deepEqual(await publishedMessageBatch(fixture.config, fixture.env, messages, fixture.origins, fixture.extra),
        [messages[0], messages[1], 'Memo=[REDACTED]', 'Memo=[REDACTED].']);
    });
  }
}

test('a trailing U+0085 is outside the token when publishing the trimmed spelling', async () => {
  const messages = ['Memo=Signature', 'Memo=Signature 7'];
  assert.deepEqual(await publishedMessageBatch({}, { OPENAI_API_KEY: 'Signature 7x\u0085' }, messages),
    [messages[0], 'Memo=[REDACTED]']);
});
