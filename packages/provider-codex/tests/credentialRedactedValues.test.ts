// ------------------------------------------------------------------------------------------------
//                credentialRedactedValues.test.ts - Each value Codex types RedactedString, from config/read or its layer, by one rule - Dependencies: redactedLayerReplay
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { codexFixtureHostPath } from './support/hostInputs.js';
import { configRead, exporter, layers, masked, published, publishedTurns } from './support/redactedLayerReplay.js';
import { createSeamsInstance } from './support/seamsInstance.js';

const BEARER = 'test-value-0000-otel-bearer-token';
const BASIC = Buffer.from('test-value-0000:basic-password').toString('base64');
const header = (variant: string, name: string) => `otel.exporter.${variant}.headers.${name}`;

test('a masked exporter header read from its layer teaches the token after its scheme: Bearer from a user layer, Basic from a project layer', async (t) => {
  const root = await layers(t, {
    'codex/config.toml': `[otel.exporter.otlp-http]\nheaders = { authorization = "Bearer ${BEARER}" }\n`,
    'repo/.codex/config.toml': `[otel.exporter.otlp-grpc]\nheaders = { "proxy-authorization" = "Basic ${BASIC}" }\n`,
  });
  const answer = configRead({ otel: { exporter: { ...exporter('otlp-http', masked({ authorization: '' })), ...exporter('otlp-grpc', masked({ 'proxy-authorization': '' })) } } }, {
    [header('otlp-http', 'authorization')]: { type: 'user', file: join(root, 'codex/config.toml'), profile: null },
    [header('otlp-grpc', 'proxy-authorization')]: { type: 'project', dotCodexFolder: join(root, 'repo/.codex') },
  });
  const text = `Exporter note: tokens ${BEARER} and ${BASIC}.`;

  const run = await published(answer, text);
  assert.deepEqual([run.streamed, run.diagnostics], [['Exporter note: tokens [REDACTED] and [REDACTED].'], []]);
});

test('a value made only of references, which Codex sends unexpanded, stays visible in a layer and in config/read; a non-empty default is a secret', async (t) => {
  const root = await layers(t, { 'codex/config.toml': '[otel.exporter.otlp-http]\nheaders = { "x-otlp-api-key" = "${OTLP_TOKEN}", authorization = "Bearer ${OTLP_BEARER}" }\n' });
  const user = { type: 'user', file: join(root, 'codex/config.toml'), profile: null };
  const answer = configRead({
    otel: { exporter: exporter('otlp-http', masked({ 'x-otlp-api-key': '', authorization: '' })) },
    model_providers: { census: { name: 'Census', base_url: 'https://census.example.com/v1',
      http_headers: { 'X-Api-Key': '${CENSUS_API_KEY}', 'X-Team-Key': '${TEAM_KEY:-test-value-0000-default-key}' } } },
  }, { [header('otlp-http', 'x-otlp-api-key')]: user, [header('otlp-http', 'authorization')]: user });
  const text = 'Exporter note: ${OTLP_TOKEN}, Bearer ${OTLP_BEARER}, ${CENSUS_API_KEY} and test-value-0000-default-key.';

  const run = await published(answer, text);
  assert.deepEqual(run.streamed, ['Exporter note: ${OTLP_TOKEN}, Bearer ${OTLP_BEARER}, ${CENSUS_API_KEY} and [REDACTED].']);
});

test('in a named map, an entry whose name carries a category term and no credential term stays visible', async (t) => {
  const root = await layers(t, { 'codex/config.toml': '[otel.exporter.otlp-http]\nheaders = { "x-api-version" = "2025-04-01-preview", "x-team" = "test-value-0000-team-name" }\n' });
  const user = { type: 'user', file: join(root, 'codex/config.toml'), profile: null };
  const answer = configRead({
    otel: { exporter: exporter('otlp-http', masked({ 'x-api-version': '', 'x-team': '' })) },
    model_providers: { azure: { name: 'Azure', base_url: 'https://census.example.com/openai',
      query_params: { 'api-version': '2025-04-01-preview', 'api-key': 'test-value-0000-azure-key' },
      http_headers: { 'content-type': 'application/json', 'x-region-token': 'test-value-0000-region-token' } } },
  }, { [header('otlp-http', 'x-api-version')]: user, [header('otlp-http', 'x-team')]: user });
  const text = 'Gateway note: 2025-04-01-preview, application/json, test-value-0000-team-name, test-value-0000-azure-key and test-value-0000-region-token.';

  const run = await published(answer, text);
  assert.deepEqual(run.streamed, ['Gateway note: 2025-04-01-preview, application/json, [REDACTED], [REDACTED] and [REDACTED].']);
});

test('in a named map a credential term always wins, and a location suffix or a system variable\'s name exempts no entry', async (t) => {
  const root = await layers(t, { 'codex/config.toml': '[otel.exporter.otlp-http]\nheaders = { "X_API_KEY_FILE" = "test-value-0000-suffix-layer-key" }\n' });
  const answer = configRead({
    otel: { exporter: exporter('otlp-http', masked({ X_API_KEY_FILE: '' })) },
    model_providers: { census: { name: 'Census', base_url: 'https://census.example.com/v1',
      query_params: { api_key_file: 'test-value-0000-suffix-key', access_token_uri: 'test-value-0000-suffix-tok', PWD: 'test-value-0000-system-pwd' },
      http_headers: { 'x-cache-dir': 'test-value-0000-cache-dir' } } },
  }, { [header('otlp-http', 'X_API_KEY_FILE')]: { type: 'user', file: join(root, 'codex/config.toml'), profile: null } });
  const text = 'Map note: test-value-0000-suffix-layer-key, test-value-0000-suffix-key, test-value-0000-suffix-tok, test-value-0000-system-pwd, test-value-0000-cache-dir.';

  const run = await published(answer, text);
  assert.deepEqual(run.streamed, ['Map note: [REDACTED], [REDACTED], [REDACTED], [REDACTED], [REDACTED].']);
});

test('the token after an HTTP auth scheme in a map entry is a secret alone at the floor, from a layer and from config/read', async (t) => {
  const basic = Buffer.from('user:pass').toString('base64');
  const root = await layers(t, { 'codex/config.toml': `[otel.exporter.otlp-http]\nheaders = { authorization = "Basic ${basic}", "x-collector-auth" = "Bearer k3y-0000-short" }\n` });
  const user = { type: 'user', file: join(root, 'codex/config.toml'), profile: null };
  const answer = configRead({
    otel: { exporter: exporter('otlp-http', masked({ authorization: '', 'x-collector-auth': '' })) },
    model_providers: { census: { name: 'Census', base_url: 'https://census.example.com/v1',
      http_headers: { Authorization: 'Api-Token dt0c01.test-value-0000-dynatrace', 'x-elastic': 'ApiKey test-value-0000-elastic' } } },
  }, { [header('otlp-http', 'authorization')]: user, [header('otlp-http', 'x-collector-auth')]: user });
  // `Api-Token` is no genuine scheme, so as `Authorization`'s first word it is a secret alone (item 6).
  const text = `Values: ${basic}, k3y-0000-short, dt0c01.test-value-0000-dynatrace and test-value-0000-elastic; short: abc; Api-Token.`;

  const run = await published(answer, text);
  assert.deepEqual(run.streamed, ['Values: [REDACTED], [REDACTED], [REDACTED] and [REDACTED]; short: abc; [REDACTED].']);
});

test('a two-word value whose first word is no auth scheme teaches no word alone, and a literal before a reference is a secret whole', async (t) => {
  const root = await layers(t, { 'codex/config.toml': '[otel.exporter.otlp-http]\nheaders = { "x-honeycomb-dataset" = "codex telemetry" }\n' });
  const answer = configRead({
    otel: { exporter: exporter('otlp-http', masked({ 'x-honeycomb-dataset': '' })) },
    model_providers: { router: { name: 'Router', base_url: 'https://router.example.com/api/v1',
      http_headers: { 'X-Title': 'Codex Assistant', 'X-Client-Name': 'Agen Workspaces', 'x-api-key': 'test-value-0000-literal-key ${KEY_SUFFIX}' } } },
  }, { [header('otlp-http', 'x-honeycomb-dataset')]: { type: 'user', file: join(root, 'codex/config.toml'), profile: null } });
  const text = 'The Assistant opened Workspaces and checked the telemetry pipeline; key test-value-0000-literal-key ${KEY_SUFFIX}.';

  const run = await published(answer, text);
  assert.deepEqual(run.streamed, ['The Assistant opened Workspaces and checked the telemetry pipeline; key [REDACTED].']);
});

test('a genuine scheme with no registered word for every name, or an English word, teaches its next word alone only under a credential-term name', async () => {
  const answer = configRead({ model_providers: { router: { name: 'Router', base_url: 'https://router.example.com/api/v1',
    http_headers: { 'X-Title': 'Basic Assistant', 'X-Route': 'Splunk test-value-0000-splunk-hec', 'X-Collector-Auth': 'Digest k3y-0000-s' } } } });
  const text = 'The Assistant read Basic Assistant; tokens test-value-0000-splunk-hec and k3y-0000-s.';

  const run = await published(answer, text);
  assert.deepEqual(run.streamed, ['The Assistant read [REDACTED]; tokens test-value-0000-splunk-hec and [REDACTED].']);
});

test('a catalog URL part made only of references, which Codex sends unexpanded, stays visible', async () => {
  const url = 'https://reader:${CATALOG_PASSWORD}@census.example.com/models?api_key=${CATALOG_API_KEY}';
  const answer = configRead({ model_providers: { census: { name: 'Census', base_url: 'https://census.example.com/v1', model_catalog_url: url } } });
  const text = 'Catalog note: set ${CATALOG_API_KEY} and ${CATALOG_PASSWORD} first.';

  assert.deepEqual((await published(answer, text)).streamed, [text]);
});

test('a catalog URL is a secret whole, and so are its password and each query value; an argument is one whole as Codex marks it', async () => {
  const url = 'https://reader:test-value-0000-url%2Bpassword@census.example.com/models?key=test-value-0000-url-key&v=2';
  const answer = configRead({ model_providers: { census: {
    name: 'Census', base_url: 'https://census.example.com/v1', model_catalog_url: url,
    auth: { command: 'gcloud', args: ['auth', 'print-access-token'] },
  } } });
  const text = 'Catalog note: test-value-0000-url+password, test-value-0000-url%2Bpassword, test-value-0000-url-key, v=2, gcloud print-access-token.';

  const run = await published(answer, text);
  assert.deepEqual(run.streamed, ['Catalog note: [REDACTED], [REDACTED], [REDACTED], v=2, gcloud [REDACTED].']);
});

test('each turn reads the layers again, so a header Codex rebuilds its exporter with mid-session is replaced', async (t) => {
  const root = await layers(t, { 'codex/config.toml': '[otel.exporter.otlp-http]\nheaders = { "x-honeycomb-team" = "test-value-0000-first-team-key" }\n' });
  const file = join(root, 'codex/config.toml');
  const answer = configRead({ otel: { exporter: exporter('otlp-http', masked({ 'x-honeycomb-team': '' })) } }, {
    [header('otlp-http', 'x-honeycomb-team')]: { type: 'user', file, profile: null },
  });

  const run = await publishedTurns(answer, ['First note: test-value-0000-first-team-key.', 'Second note: test-value-0000-later-team-key.'], async () => {
    await writeFile(file, '[otel.exporter.otlp-http]\nheaders = { "x-honeycomb-team" = "test-value-0000-later-team-key" }\n');
  });
  assert.deepEqual(run.completed, ['First note: [REDACTED].', 'Second note: [REDACTED].']);
});

test('each turn reads every layer whole, so a header added to a layer mid-session, which config/read never listed, is replaced', async (t) => {
  const root = await layers(t, { 'codex/config.toml': '[otel.exporter.otlp-http]\nheaders = { "x-honeycomb-team" = "test-value-0000-first-team-key" }\n' });
  const file = join(root, 'codex/config.toml');
  const answer = configRead({ otel: { exporter: exporter('otlp-http', masked({ 'x-honeycomb-team': '' })) } }, {
    [header('otlp-http', 'x-honeycomb-team')]: { type: 'user', file, profile: null },
  });

  const run = await publishedTurns(answer, ['First note: test-value-0000-first-team-key.', 'Second note: test-value-0000-added-dataset.'], async () => {
    await writeFile(file, '[otel.exporter.otlp-http]\nheaders = { "x-honeycomb-team" = "test-value-0000-first-team-key", "x-honeycomb-dataset" = "test-value-0000-added-dataset" }\n');
  });
  assert.deepEqual(run.completed, ['First note: [REDACTED].', 'Second note: [REDACTED].']);
});

test('each turn reads whole every layer origins names, so a header added mid-session to a layer that set no such value is replaced', async (t) => {
  const root = await layers(t, { 'codex/config.toml': 'model = "gpt-6.1-sol"\n' });
  const file = join(root, 'codex/config.toml');
  const answer = configRead({ model: 'gpt-6.1-sol' }, { model: { type: 'user', file, profile: null } });

  const run = await publishedTurns(answer, ['First note: nothing yet.', 'Second note: test-value-0000-added-mid-session-key.'], async () => {
    await writeFile(file, 'model = "gpt-6.1-sol"\n[otel.exporter.otlp-http]\nheaders = { "x-honeycomb-team" = "test-value-0000-added-mid-session-key" }\n');
  });
  assert.deepEqual(run.completed, ['First note: nothing yet.', 'Second note: [REDACTED].']);
});

test('each turn reads the system and managed layers whole, so a header added to either mid-session, which origins never named, is replaced', async (t) => {
  const [system, managed] = ['/etc/codex/config.toml', '/etc/codex/managed_config.toml'].map((path) => codexFixtureHostPath(path)!);
  t.after(() => Promise.all([system!, managed!].map((file) => rm(file, { force: true }))));
  const answer = configRead({ model: 'gpt-6.1-sol' });

  const run = await publishedTurns(answer, ['First note: nothing yet.', 'Second note: test-value-0000-system-team-key, test-value-0000-managed-team-key.'], async () => {
    await mkdir(dirname(system!), { recursive: true });
    await writeFile(system!, '[otel.exporter.otlp-http]\nheaders = { "x-honeycomb-team" = "test-value-0000-system-team-key" }\n');
    await writeFile(managed!, '[otel.exporter.otlp-http]\nheaders = { "x-honeycomb-team" = "test-value-0000-managed-team-key" }\n');
  });
  assert.deepEqual(run.completed, ['First note: nothing yet.', 'Second note: [REDACTED], [REDACTED].']);
});

test('a layer the opening read that no longer parses before a later turn makes that turn say the stores were not read again', async (t) => {
  const root = await layers(t, { 'codex/config.toml': '[otel.exporter.otlp-http]\nheaders = { "x-honeycomb-team" = "test-value-0000-first-team-key" }\n' });
  const file = join(root, 'codex/config.toml');
  const answer = configRead({ otel: { exporter: exporter('otlp-http', masked({ 'x-honeycomb-team': '' })) } }, {
    [header('otlp-http', 'x-honeycomb-team')]: { type: 'user', file, profile: null },
  });

  const run = await publishedTurns(answer, ['First note.', 'Second note.'], async () => { await writeFile(file, '[otel.exporter.otlp-http\n'); });
  assert.deepEqual(run.warnings, ['codex_credential_stores_not_reread']);
});

test('the opening reads the layers before it releases the stderr it held, so a layer value Codex prints then is replaced', async (t) => {
  const root = await layers(t, { 'codex/config.toml': '[otel.exporter.otlp-http]\nheaders = { "x-honeycomb-team" = "test-value-0000-stderr-team-key" }\n' });
  const read = { config: { otel: { exporter: exporter('otlp-http', masked({ 'x-honeycomb-team': '' })) } }, origins: {
    [header('otlp-http', 'x-honeycomb-team')]: { name: { type: 'user', file: join(root, 'codex/config.toml'), profile: null }, version: 'sha256:0' },
  } };
  const respond = createCodexScriptResponder({});
  const codex = createScriptedCodexProcess([], (message, process) => {
    if ('method' in message && message.method === 'initialize') process.writeStderr('opening test-value-0000-stderr-team-key x\n');
    if ('method' in message && 'id' in message && message.method === 'config/read') {
      process.push({ id: message.id, result: read } as CodexAppServerInboundMessage);
      return;
    }
    for (const reply of respond(message)) process.push(reply);
  });
  const stderr: string[] = [];
  const fixture = await createSeamsInstance({
    configuration: { credentials: 'harness-login' },
    options: { stderr: (chunk) => { stderr.push(Buffer.from(chunk).toString()); } },
    codex: (purpose, index) => purpose === 'session' && index === 0 ? codex : undefined,
  });
  t.after(() => fixture.dispose());
  const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
  t.after(() => session.close({ reason: 'other' }));

  assert.equal(stderr.join(''), 'opening [REDACTED] x\n');
});

test('the layer is read whatever config/read shows, so a mask Codex spells another way still teaches the value, and an unread layer is untraced', async (t) => {
  const root = await layers(t, { 'codex/config.toml': '[otel.exporter.otlp-http]\nheaders = { "x-api-key" = "test-value-0000-respelled-key" }\n' });
  const shownAs = (origin: object | undefined) => configRead({ otel: { exporter: exporter('otlp-http', { 'x-api-key': '***' }) } },
    origin === undefined ? {} : { [header('otlp-http', 'x-api-key')]: origin });
  const text = 'Exporter note: test-value-0000-respelled-key.';

  const read = await published(shownAs({ type: 'user', file: join(root, 'codex/config.toml'), profile: null }), text);
  const unread = await published(shownAs({ type: 'sessionFlags' }), text);
  assert.deepEqual([read.streamed, read.diagnostics, unread.diagnostics],
    [['Exporter note: [REDACTED].'], [], ['codex_configuration_credentials_untraced']]);
});
