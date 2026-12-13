import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { CREDENTIAL_MATRIX_ROUTES } from './support/credentialSourceFixtures.js';
import { layers } from './support/redactedLayerReplay.js';

const masked = '[REDACTED]';
const echo = (value: string) => 'Seen ' + value + '.';
const identity = (value: string) => value;
const catalogPath = 'model_providers.fixture.model_catalog_url';
const queryBase = 'https://127.0.0.1:9/models?sig=';
type UrlRoute = 'proxy' | 'dotenv proxy' | 'environments' | 'catalog' | 'masked catalog';

async function urlMessages(t: TestContext, route: UrlRoute, url: string, texts: readonly (string | readonly string[])[], written = JSON.stringify(url)) {
  const file = '.codex/config.toml';
  const isCatalog = route === 'catalog' || route === 'masked catalog';
  const home = await layers(t, isCatalog ? { [file]: catalogPath + ' = ' + written }
    : route === 'environments' ? { '.codex/environments.toml': '[[environments]]\nid="fixture"\nurl=' + written.replace('https:', 'wss:').replace('http:', 'wss:') }
      : route === 'dotenv proxy' ? { '.codex/.env': 'HTTPS_PROXY=' + written + '\n' } : {});
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), ...(route === 'proxy' ? { HTTPS_PROXY: url } : {}) };
  const config = isCatalog ? { model_providers: { fixture: { model_catalog_url: route === 'catalog' ? url : '[redacted]' } } } : {};
  const origins = isCatalog ? { [catalogPath]: { name: { type: 'user', file: join(home, file), profile: null }, version: 'sha256:0' } } : {};
  return publishedMessageBatch(config, env, texts, origins);
}

for (const route of ['proxy', 'dotenv proxy', 'environments', 'catalog', 'masked catalog'] as const) {
  test(`a rejected whole URL supplies no components via ${route}`, async (t) => {
    const url = 'https://public:inventory@127.0.0.1 /models?sig=test-value-0000-invalid';
    const messages = ['Daily inventory.', 'Seen test-value-0000-invalid.'];
    assert.deepEqual(await urlMessages(t, route, url, messages), messages);
  });

  test(`an explicit HTTP scheme preserves the URL's username and password via ${route}`, async (t) => {
    const username = 'fixture-inventory';
    const password = 'test-value-0000-proxy';
    const publicText = `Daily ${username}.`;
    const proxy = route === 'proxy' || route === 'dotenv proxy';
    const scheme = proxy ? 'HtTp://' : 'HtTp:';
    assert.deepEqual(await urlMessages(t, route, `${scheme}${username}@127.1`, [publicText]), [publicText]);
    if (route === 'environments') {
      assert.deepEqual(await urlMessages(t, route, `wss://${username}:${password}@127.0.0.1`, [publicText, echo(password)]),
        [publicText, echo(masked)]);
      assert.deepEqual(await urlMessages(t, route, `wss:${username}:${password}@127.0.0.1`, [publicText, echo(password)]),
        [publicText, echo(password)]);
      return;
    }
    assert.deepEqual(await urlMessages(t, route, `${scheme}${username}:${password}@127.1`, [publicText, echo(password)]),
      [publicText, echo(masked)]);
  });
}

for (const route of ['proxy', 'dotenv proxy'] as const) {
  test(`a bare proxy authority keeps its implicit HTTP password via ${route}`, async (t) => {
    const username = 'fixture-inventory';
    const password = 'test-value-0000-proxy';
    assert.deepEqual(await urlMessages(t, route, `${username}:${password}@127.1`, [echo(username), echo(password)]),
      [echo(username), echo(masked)]);
  });
}

for (const route of ['catalog', 'masked catalog'] as const) {
  test(`form decoding retains malformed escapes and maps UTF-8 and TOML spans via ${route}`, async (t) => {
    const raw = 'test-value-0000%+tail%2F%E2%82%41%F0%9F%94%91';
    const decoded = 'test-value-0000% tail/\uFFFDA🔑';
    const toml = raw.replace('%2F', String.raw`\u00252F`);
    const texts = [echo(decoded), echo(raw), echo(toml), echo('public name')];
    assert.deepEqual(await urlMessages(t, route, queryBase + raw, texts, '"' + queryBase + toml + '"'),
      [echo(masked), echo(masked), echo(masked), echo('public name')]);
  });
}

for (const route of ['proxy', 'environments', 'catalog', 'masked catalog'] as const) {
  for (const separator of ['+', '%20']) {
    test(`query scheme and D56 token positions via ${route} with ${separator}`, async (t) => {
      const rawToken = '%74est%2Dkey';
      const writtenToken = String.raw`%74est\u00252Dkey`;
      const texts = ['Show Signature', 'Show Signature te', 'Show Signature test',
        'Show Signature' + separator, 'Show Signature' + separator + '%74es',
        'Show Signature' + separator + '%74est',
        ['Seen Signature' + separator, rawToken + '.'],
        echo('Signature test-key'), echo('test-key'), echo(rawToken), echo(writtenToken)];
      const learnsQuery = route === 'catalog' || route === 'masked catalog';
      const expected = learnsQuery ? ['Show Signature', 'Show Signature te', 'Show ' + masked,
        'Show Signature' + separator, 'Show Signature' + separator + '%74es', 'Show ' + masked,
        echo(masked), echo(masked), echo(masked), echo(masked), echo(masked)]
        : texts.map((text) => typeof text === 'string' ? text : text.join(''));
      assert.deepEqual(await urlMessages(t, route, queryBase + 'Signature' + separator + rawToken, texts,
        '"' + queryBase + 'Signature' + separator + writtenToken + '"'), expected);
    });
  }
}

const defaultSites = ['processEnvironment', 'modelQueryParameter', 'pluginEnvironment', 'environmentsMap', 'mcpLiteral', 'redactedMap', 'pluginLiteral', 'googleHeader'];
for (const route of CREDENTIAL_MATRIX_ROUTES.filter(({ key }) => defaultSites.includes(key))) {
  test(`a default's genuine scheme token keeps its own spelling via ${route.label}`, async (t) => {
    const token = 'test-value-0000-fixture';
    const written = String.raw`test\u002dvalue\u002d0000\u002dfixture`;
    const text = '${X:-Bearer ' + token + '}';
    const fixture = await route.build(t, { text, name: 'API_TOKEN', render: (value) => value.replaceAll(token, written), wire: identity });
    const messages = [token, written, 'Bearer ' + token, 'Bearer ' + written, text].map(echo);
    messages.push('Show Bearer', 'Show Bearer test', 'Show Bearer test-value-', 'Show Bearer test-value-0');
    assert.deepEqual(await publishedMessageBatch(fixture.config, fixture.env, messages, fixture.origins),
      [...Array.from({ length: 5 }, () => echo(masked)), 'Show Bearer', 'Show Bearer test', 'Show Bearer test-value-', 'Show ' + masked]);
  });
}
