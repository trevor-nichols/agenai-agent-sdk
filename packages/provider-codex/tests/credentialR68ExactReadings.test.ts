import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { CREDENTIAL_MATRIX_ROUTES } from './support/credentialSourceFixtures.js';

const body = 'test-value-0000a';
const hidden = '[REDACTED]';
const quote = (text: string) => '<' + text + '>';
const memo = (text: string) => 'Memo=' + text;
const endings = ['\n', '\r\n', '\r'];
type Route = (typeof CREDENTIAL_MATRIX_ROUTES)[number];

async function publish(t: TestContext, route: Route, text: string, probes: readonly string[]) {
  const fixture = await route.build(t, { text, name: '', wire: (value) => value, render: (value) => JSON.stringify(value).slice(1, -1) });
  return publishedMessageBatch(fixture.config, fixture.env, probes, fixture.origins, fixture.extra);
}

const fileKeys = new Set(['googleSubjectText', 'googleSubjectJson', 'awsTokenFile', 'azureFederatedToken', 'gcloudAccessToken']);
const routes = CREDENTIAL_MATRIX_ROUTES.filter((route) => fileKeys.has(route.key) && route.label !== 'AWS container token file');

for (const route of routes) {
  test(`${route.label} / an ended prefix uses the exact file value's threshold`, async (t) => {
    for (const ending of endings) {
      const exact = body + ending;
      const short = memo(body.slice(0, 8));
      const probes = [short, memo(body.slice(0, 9)), short + '!', quote(exact), quote(body)];
      assert.deepEqual(await publish(t, route, exact, probes), [short, memo(hidden), probes[2], quote(hidden), quote(hidden)], JSON.stringify(ending));
    }
  });

  test(`${route.label} / whole readings inherit admission at the floor`, async (t) => {
    for (const [exact, reading] of [[' test-v0 ', 'test-v0'], ['\u{e0020}' + body + '\u2060', body], [body + '\n\r\n', body]]) {
      const probes = [quote(exact), quote(reading)];
      assert.deepEqual(await publish(t, route, exact, probes), [quote(hidden), quote(hidden)], JSON.stringify(exact));
    }
  });
}

for (const source of ['application', 'googleSubjectText', 'googleSubjectJson'] as const) {
  test(`${source} / public scheme and blank readings remain visible`, async (t) => {
    const route = CREDENTIAL_MATRIX_ROUTES.find(({ key }) => key === source)!;
    for (const text of [' Negotiate ', '\ufeffNegotiate\u200b', 'Negotiate\n', '\t  \t', ' \u200b'.repeat(5)]) {
      const probes = [quote(text), quote('Negotiate'), memo('Negotiate')];
      assert.deepEqual(await publish(t, route, text, probes), probes, JSON.stringify(text));
    }
  });
}

test('a genuine scheme measures half of its exact token', async (t) => {
  const route = CREDENTIAL_MATRIX_ROUTES.find(({ key }) => key === 'googleSubjectText')!;
  const short = memo('Signature ' + body.slice(0, 7));
  const half = memo('Signature ' + body.slice(0, 8));
  assert.deepEqual(await publish(t, route, 'Signature ' + body + '\n', [short, half]), [short, memo(hidden)]);
});
