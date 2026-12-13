import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { CREDENTIAL_MATRIX_ROUTES } from './support/credentialSourceFixtures.js';

for (const key of ['application', 'gcloudAccessToken', 'azureFederatedToken'] as const) {
  test(`${key} / trailing spaces count toward the ended-prefix threshold`, async (t) => {
    const body = 'test-value-0000a';
    const exact = body + '  ';
    const route = CREDENTIAL_MATRIX_ROUTES.find((entry) => entry.key === key)!;
    const fixture = await route.build(t, { text: exact, name: '', wire: (text) => text, render: (text) => text });
    const short = 'Memo=' + body.slice(0, 8);
    const messages = [short, 'Memo=' + body.slice(0, 9), '<' + body + '>', '<' + exact + '>', short + '!'];
    assert.deepEqual(await publishedMessageBatch(fixture.config, fixture.env, messages, fixture.origins, fixture.extra),
      [short, 'Memo=[REDACTED]', '<[REDACTED]>', '<[REDACTED]>', short + '!']);
  });
}
