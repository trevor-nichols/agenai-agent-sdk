import test from 'node:test';

import { openCodeConfigurationScene, openCodeProjectReport } from './support/configurationScene.js';
import { formValue } from './support/oauthSpellings.js';
import { expectFreshToolResults, masked, mcpBasic, remoteMcp, writeSceneFiles } from './support/processCredentialScene.js';

const visible = (text: string) => [text, text] as const;
const form = (value: string) => `client_secret=${formValue(value)}`;

test('one legacy alias map ties the selected client to its decoded and authored JSON spellings', async () => {
  const secret = 'test-value-0000-legacy/selected+value';
  const discarded = 'test-value-0000-losing/alias+value';
  const id = 'fixture-selected';
  const otherID = 'fixture-losing';
  const callback = 'http://localhost:12345/fixture-callback';
  const scope = 'openid fixture-profile';
  const written = { mcp: { fixture: remoteMcp({ clientId: id, client_id: otherID, clientSecret: secret, client_secret: discarded,
    redirectUri: callback, callbackPort: 12345, scope }) } };
  const report = { mcp: { servers: { fixture: remoteMcp({ client_id: id, client_secret: secret, redirect_uri: callback, callback_port: 12345, scope }) } } };
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(report), env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  const escaped = secret.replace('/', '\\u002f');
  const wrong = discarded.replace('/', '\\u002f');
  const source = JSON.stringify(written).replace(secret, escaped).replace(discarded, wrong);
  writeSceneFiles(scene, { 'proj/opencode.json': source });
  await expectFreshToolResults(scene, [[source, source.replace(escaped, masked)], [secret, masked],
    [mcpBasic(id, secret), `Basic ${masked}`], [form(secret), `client_secret=${masked}`],
    ...[mcpBasic(otherID, secret), form(discarded), wrong, callback, scope, 'Callback 12345 stays visible.'].map(visible)]);
});

test('a server key evaluated before parsing carries the authored file origin into both MCP forms', async () => {
  const id = 'fixture-renamed-id';
  const secret = 'test-value-0000-rename+/=&{file:literal-marker}';
  const adjacent = 'test-value-0000-adjacent+value';
  const adjacentID = 'fixture-adjacent-id';
  const unresolved = '{file:unresolved-authored}';
  const mcp = (name: string, value: string) => ({ mcp: { servers: {
    [name]: remoteMcp({ client_id: id, client_secret: value }), adjacent: remoteMcp({ client_id: adjacentID, client_secret: adjacent }),
    unresolved: remoteMcp({ client_id: 'fixture-unresolved', client_secret: unresolved }),
  } } });
  const scene = openCodeConfigurationScene({ written: mcp('{env:FIXTURE_SERVER_NAME}', '{file:fixture-secret}'),
    report: openCodeProjectReport(mcp('renamed-server', secret)),
    files: { 'proj/fixture-secret': secret }, env: { FIXTURE_SERVER_NAME: 'renamed-server', OPENCODE_CONFIG_CONTENT: '{}' } });
  await expectFreshToolResults(scene, [[mcpBasic(id, secret), `Basic ${masked}`], [form(secret), `client_secret=${masked}`],
    [mcpBasic(adjacentID, adjacent), `Basic ${masked}`],
    ...[mcpBasic(adjacentID, secret), mcpBasic(id, adjacent), mcpBasic('fixture-unresolved', unresolved), form(unresolved), 'ordinary registry text'].map(visible)]);
});

test('the authored field mapping follows renamed provider and tool map members', async () => {
  const key = 'test-value-0000-renamed/ordinary-field';
  const formatter = 'test-value-0000-renamed/format-map';
  const lsp = 'test-value-0000-renamed/lsp-map';
  const config = (member: string) => ({ providers: { [member]: { settings: { apiKey: key } } },
    formatter: { [member]: { command: ['fixture-format'], environment: { GITHUB_TOKEN: formatter, NODE_ENV: 'production' } } },
    lsp: { [member]: { command: ['fixture-lsp'], env: { GITHUB_TOKEN: lsp, NODE_ENV: 'development' } } } });
  const authored = config('{env:FIXTURE_MEMBER_NAME}');
  const scene = openCodeConfigurationScene({ written: authored, report: openCodeProjectReport(config('renamed')),
    env: { FIXTURE_MEMBER_NAME: 'renamed', OPENCODE_CONFIG_CONTENT: '{}' } });
  const values = [key, formatter, lsp];
  const encoded = values.map((value) => value.replace('/', '\\u002f'));
  let source = JSON.stringify(authored);
  for (const [index, value] of values.entries()) source = source.replace(value, encoded[index]!);
  writeSceneFiles(scene, { 'proj/opencode.json': source });
  await expectFreshToolResults(scene, [...encoded.map((value) => [value, masked] as const),
    ...['production', 'development', 'ordinary member text'].map(visible)]);
});

test('a substituted environment entry is classified under its effective name and keeps its JSON spelling', async () => {
  const values = ['language', 'formatter', 'local-mcp'].map((source) => `test-value-0000-${source}/literal`);
  const ordinary = 'ordinary-tool-output/label';
  const config = (name: string, label: string) => {
    const env = (value: string) => ({ [name]: value, [label]: ordinary });
    return {
      lsp: { fixture: { command: ['fixture-lsp'], env: env(values[0]!) } },
      formatter: { fixture: { command: ['fixture-format'], environment: env(values[1]!) } },
      mcp: { servers: { fixture: { type: 'local', command: ['fixture-mcp'], environment: env(values[2]!) } } },
    };
  };
  const written = config('{env:FIELD_NAME}', '{env:LABEL_NAME}');
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(config('GITHUB_TOKEN', 'NODE_ENV')),
    env: { FIELD_NAME: 'GITHUB_TOKEN', LABEL_NAME: 'NODE_ENV', OPENCODE_CONFIG_CONTENT: '{}' } });
  const json = (value: string) => value.replace('/', '\\u002f');
  let source = JSON.stringify(written);
  for (const value of [...values, ordinary]) source = source.replaceAll(value, json(value));
  writeSceneFiles(scene, { 'proj/opencode.json': source });
  await expectFreshToolResults(scene, [...values.flatMap((value) => [[value, masked], [json(value), masked]] as const),
    visible(ordinary), visible(json(ordinary)), visible('GITHUB_TOKEN')]);
});

test('a retired provider ID, a legacy variant ID and a renamed field preserve the selected JSON spellings', async () => {
  const key = 'test-value-0000-azure/selector';
  const fast = 'test-value-0000-variant/fast';
  const slow = 'test-value-0000-variant/slow';
  const ordinary = 'ordinary-variant-label/plain';
  const written = { provider: { 'azure-cognitive-services': { options: { '{env:FIXTURE_FIELD}': key }, models: {
    fixture: { variants: { fast: { apiKey: fast, baseURL: ordinary }, slow: { apiKey: slow } } },
  } } } };
  const report = { providers: { azure: { settings: { apiKey: key }, models: { fixture: { variants: [
    { id: 'slow', settings: { apiKey: slow } }, { id: 'fast', settings: { apiKey: fast, baseURL: ordinary } },
  ] } } } } };
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(report),
    env: { FIXTURE_FIELD: 'apiKey', OPENCODE_CONFIG_CONTENT: '{}' } });
  const json = (value: string) => value.replace('/', '\\u002f');
  let source = JSON.stringify(written);
  for (const value of [key, fast, slow, ordinary]) source = source.replace(value, json(value));
  writeSceneFiles(scene, { 'proj/opencode.json': source });
  await expectFreshToolResults(scene, [...[key, fast, slow].flatMap((value) => [[value, masked], [json(value), masked]] as const),
    visible(ordinary), visible(json(ordinary)), visible('apiKey')]);
});

test('same-ID native variants and distinct OpenRouter map members retain every credential occurrence', async () => {
  const [first, second, options, settings] = ['first-variant', 'second-variant', 'options-entry', 'settings-entry']
    .map((caseName) => `test-value-0000-${caseName}/key`);
  const label = 'ordinary-choice-label';
  const config = { providers: { openrouter: { settings: { api_keys: { options, settings } },
    models: { fixture: { variants: [{ id: 'same', settings: { apiKey: first, label } }, { id: 'same', settings: { apiKey: second } }] } },
  } } };
  const json = (value: string) => value.replace('/', '\\u002f');
  const scene = openCodeConfigurationScene({ written: config, report: openCodeProjectReport(config), env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  let source = JSON.stringify(config);
  const values = [first!, second!, options!, settings!];
  for (const value of values) source = source.replace(value, json(value));
  writeSceneFiles(scene, { 'proj/opencode.json': source });
  await expectFreshToolResults(scene, [...values.flatMap((value) => [[value, masked], [json(value), masked]] as const), visible(label)]);
});

test('a literal slash key stays ordinary beside a nested TLS credential', async () => {
  const display = 'ordinary-tls-display-label';
  const key = 'test-value-0000-tls/private-key';
  const config = { providers: { fixture: { settings: { 'tls/key': display, tls: { key } } } } };
  const scene = openCodeConfigurationScene({ written: config, report: openCodeProjectReport(config), env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  const source = JSON.stringify(config).replace(key, key.replace('/', '\\u002f'));
  writeSceneFiles(scene, { 'proj/opencode.json': source });
  await expectFreshToolResults(scene, [visible(display), [key, masked], [key.replace('/', '\\u002f'), masked]]);
});

test('inline map names admit literal credential entries and wait for an expression to evaluate', async () => {
  const label = 'release-channel-canary';
  const key = 'test-value-0000-inline-map-literal';
  const config = (name: string) => ({ formatter: { fixture: { command: ['fixture-format'], environment: { [name]: label, GITHUB_TOKEN: key } } } });
  const scene = openCodeConfigurationScene({ written: {}, report: () => [{ type: 'document', info: config('NODE_ENV') }],
    env: { MAP_KEY_NAME: 'NODE_ENV', OPENCODE_CONFIG_CONTENT: JSON.stringify(config('{env:MAP_KEY_NAME}')) } });
  await expectFreshToolResults(scene, [visible(label), [key, masked]]);
});

test('only the accepted provider supplies admission and its spelling can occur anywhere in the authored file', async () => {
  const config = (key: string) => ({ settings: { apiKey: key } });
  const [legacy, native, later] = ['legacy-selected', 'rejected-native', 'native-selected'].map((name) => `test-value-0000-${name}/key`);
  const json = (value: string) => value.replace('/', '\\u002f');
  const written = { provider: { fixture: { options: { apiKey: legacy! } }, second: { options: { apiKey: 'ordinary-losing-candidate' } } },
    providers: { fixture: { ...config(native!), models: { invalid: { releaseDate: 'clearly not a date' } } }, second: config(later!) },
    instructions: [legacy!, later!] };
  const report = { providers: { fixture: config(legacy!), second: config(later!) } };
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(report), env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  const alt = (value: string) => value.replace('-', '\\u002d');
  const source = JSON.stringify(written).replace(later!, json(later!)).replace(legacy!, json(legacy!))
    .replace(legacy!, alt(legacy!)).replace(later!, alt(later!)).replace(native!, json(native!));
  writeSceneFiles(scene, { 'proj/opencode.json': source });
  await expectFreshToolResults(scene, [...[legacy!, later!].flatMap((value) => [[value, masked], [json(value), masked], [alt(value), masked]] as const),
    visible(native!), visible(json(native!)), visible('ordinary-losing-candidate')]);
});

test('selected legacy provider and model endpoints protect the written query span by value', async () => {
  const [parent, model, losing, active] = ['provider-query', 'model-query', 'losing-query', 'current-query']
    .map((name) => `test-value-0000-${name}`);
  const raw = (value: string) => `${value}%2Fkey`;
  const url = (value: string) => `https://example.invalid/?token=${raw(value)}&label=ordinary-endpoint-label`;
  const json = (value: string) => raw(value).replace('test', 't\\u0065st');
  const written = { provider: { accepted: { api: url(parent!), models: { fixture: { provider: { api: url(model!) } } } },
    mixed: { api: url(losing!) } }, providers: { mixed: { settings: { baseURL: url(active!) } } } };
  const report = { providers: { accepted: { settings: { baseURL: url(parent!) }, models: { fixture: { settings: { baseURL: url(model!) } } } },
    mixed: { settings: { baseURL: url(active!) } } } };
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(report), env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  let source = JSON.stringify(written);
  for (const value of [parent!, model!, losing!, active!]) source = source.replace(raw(value), json(value));
  writeSceneFiles(scene, { 'proj/opencode.json': source });
  await expectFreshToolResults(scene, [...[parent!, model!, active!].flatMap((value) => [[value + '/key', masked], [json(value), masked]] as const),
    visible(losing! + '/key'), visible(json(losing!)), visible('ordinary-endpoint-label')]);
});
