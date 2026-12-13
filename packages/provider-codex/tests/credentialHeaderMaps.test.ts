// ------------------------------------------------------------------------------------------------
//                credentialHeaderMaps.test.ts - Codex's header maps name a credential only by substitution or as the token after an auth scheme - Dependencies: credentialDifferential, displayScriptedTurns
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { replay } from './support/credentialDifferential.js';
import { configRead, messageTurn, snapshots, streams } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';

const SCHEMED = 'gateway-scheme-synthetic-0123456789';
const PROXIED = 'proxy-scheme-synthetic-0123456789';
const EXPORTER_SCHEMED = 'exporter-scheme-synthetic-0123456789';
const SUBSTITUTED = 'gateway-key-synthetic-0123456789';
const EXPORTER_SUBSTITUTED = 'exporter-team-synthetic-0123456789';
const LEADING_SPACE = 'leading-space-synthetic-0123456789';
const TRAILING_NEWLINE = 'trailing-newline-synthetic-0123456789';
const FIFTEEN = 'short-token-123';
const SIXTEEN = 'exact-token-1234';

const ENV = {
  SYNTHETIC_GATEWAY_KEY: SUBSTITUTED,
  SYNTHETIC_EXPORTER_TEAM: EXPORTER_SUBSTITUTED,
  SYNTHETIC_EXPORTER_TOKEN: EXPORTER_SCHEMED,
};

const server = (headers: object) => ({ url: 'https://mcp.example.com/mcp', http_headers: headers });
const exporter = (headers: object) => ({ 'otlp-http': { endpoint: 'https://otel.example.com', headers } });

/**
 * Header maps of every kind Codex's `config/read` returns, credentials beside ordinary values. Codex 0.167.2 shows exporter
 * header values as `[redacted]`; an earlier one showed them, as `trace_exporter` and `metrics_exporter` do here.
 */
const HEADERS = {
  model_providers: { gateway: {
    name: 'Gateway', base_url: 'https://gateway.example.com/v1',
    http_headers: { 'X-Gateway-Auth': `Bearer ${SCHEMED}` },
    env_http_headers: { 'X-Api-Key': 'SYNTHETIC_GATEWAY_KEY' },
  } },
  mcp_servers: {
    noted: server({ 'X-Note': 'Token budget', 'X-Team': 'platform' }),
    proxied: server({ 'Proxy-Authorization': `bAsIc ${PROXIED}` }),
    short: server({ Authorization: `Bearer ${FIFTEEN}` }),
    exact: server({ Authorization: `Bearer ${SIXTEEN}` }),
    phrase: server({ Authorization: 'Bearer two words-synthetic-0123456789' }),
    // With no credential term in the name, a registered scheme teaches its token, decided on the trimmed value.
    padded: server({ 'X-Prefix': ` Token ${LEADING_SPACE}`, 'X-Suffix': `Token ${TRAILING_NEWLINE}\n` }),
  },
  otel: {
    exporter: exporter({ authorization: '[redacted]' }),
    trace_exporter: exporter({ 'x-honeycomb-team': EXPORTER_SUBSTITUTED }),
    metrics_exporter: exporter({ 'x-metrics-auth': `Bearer ${EXPORTER_SCHEMED}` }),
  },
};

/** Codex's assistant message `text`, as the application reads it streamed and completed, under the header configuration. */
async function published(text: string) {
  const run = await replay({ env: ENV, answers: { 'config/read': configRead(() => HEADERS) }, turnsByPrompt: { headers: messageTurn([text]) } },
    async (codex) => (await playTurn(codex, 'headers')).published);
  return { streamed: Object.values(streams(run.published)), completed: snapshots(run.published, text.slice(0, 12)) };
}

test('an MCP header value that is a phrase under a name with no credential term, such as `X-Note: Token budget`, is ordinary, and so is Codex\'s `[redacted]` mask', async () => {
  const text = 'Header note: the Token budget is spent; the budget resets at noon. Codex shows [redacted] itself.';
  assert.deepEqual(await published(text), { streamed: [text], completed: [text] });
});

test('literal header values with ordinary text or extra words stay ordinary, and a registered scheme padded with whitespace protects its token', async () => {
  const text = `Header note: team platform, two words-synthetic-0123456789, ${LEADING_SPACE}, ${TRAILING_NEWLINE}.`;
  const shown = 'Header note: team platform, two words-synthetic-0123456789, [REDACTED], [REDACTED].';
  assert.deepEqual(await published(text), { streamed: [shown], completed: [shown] });
});

test('the token after a scheme under a credential-term header, in any case, is replaced, and in an Authorization header from the floor', async () => {
  const text = `Header note: ${SCHEMED}, ${PROXIED}, ${EXPORTER_SCHEMED}, ${SIXTEEN} and ${FIFTEEN} were refused.`;
  const shown = 'Header note: [REDACTED], [REDACTED], [REDACTED], [REDACTED] and [REDACTED] were refused.';
  assert.deepEqual(await published(text), { streamed: [shown], completed: [shown] });
});

test('an environment-filled credential and an exporter header a Codex shows unmasked are replaced', async () => {
  const text = `Header note: ${SUBSTITUTED} and ${EXPORTER_SUBSTITUTED} were refused.`;
  const shown = 'Header note: [REDACTED] and [REDACTED] were refused.';
  assert.deepEqual(await published(text), { streamed: [shown], completed: [shown] });
});

const SHORT_AUTH_HEADERS: readonly string[] = [
  'X-Project-Passphrase', 'x-project-pwd', 'X-Account-Cookie', 'X-Project-Cred',
  'x-account-jwt', 'X-Project-Bearer', 'uptrace-dsn',
];

const AUTH_HEADERS = [
  'x-goog-api-key', 'Ocp-Apim-Subscription-Key', 'x-portkey-api-key', 'PRIVATE-TOKEN', 'X-Figma-Token',
  'x-otlp-api-key', 'X-Client-Proof', 'X-Region-Auth', 'Authorization', 'Proxy-Authorization', 'X-Api-Key',
  'X-Auth-Token', 'X-Credential', 'X-Password', 'X-Signature', 'X-Account-Key', 'X-Project-Token',
  'X-Version-Secret', 'X-Trace-Auth', 'X-User-Agent-Signature', 'x-honeycomb-team',
  ...SHORT_AUTH_HEADERS,
] as const;

const METADATA_HEADERS = [
  ['anthropic-version', '2023-06-01'], ['api-version', 'v2'], ['x-api-version', 'v2026-09'],
  ['x-datadog-trace-id', '1234567'], ['x-azure-region', 'australiaeast'], ['x-goog-user-project', 'sample-project'],
  ['x-service-account-id', 'service-account-123'], ['x-gateway-org', 'example-org'], ['openai-organization', 'example-corp'],
  ['cdn-content-type', 'application/json'], ['x-delegated-user-agent', 'SampleBrowser/1'], ['x-b3-spanid', 'abcd4321efgh'],
  ['x-ms-client-request-id', '33334444aabb'],
] as const;

const named = (name: string) => ({ [name]: 'HV', 'x-region': 'GW_REGION' });
const ENV_ROUTES: readonly (readonly [string, (name: string) => object])[] = [
  ['model provider env_http_headers', (name) => ({ model_providers: { gw: {
    name: 'Gateway', base_url: 'https://gateway.example.com/v1', env_http_headers: named(name),
  } } })],
  ['MCP env_http_headers', (name) => ({ mcp_servers: { gw: { ...server({}), env_http_headers: named(name) } } })],
];
const gateway = (map: string) => (header: string, value: string) => ({ model_providers: { gw: {
  name: 'Gateway', base_url: 'https://gateway.example.com/v1', [map]: { [header]: value },
} } });
/** Maps whose values Codex types `RedactedString`, as a Codex that shows them in config/read reports them. */
const REDACTED_ROUTES: readonly (readonly [string, (header: string, value: string) => object])[] = [
  ...(['exporter', 'trace_exporter', 'metrics_exporter'] as const).map((kind) => [
    `OTLP ${kind}`, (header: string, value: string) => ({ otel: { [kind]: exporter({ [header]: value }) } }),
  ] as const),
  ['model provider http_headers', gateway('http_headers')],
  ['model provider query_params', gateway('query_params')],
];
const ROUTES = [
  ...ENV_ROUTES.map(([name, config]) => ({ name, config: (header: string, _value: string) => config(header), redacted: false })),
  ...REDACTED_ROUTES.map(([name, config]) => ({ name, config, redacted: true })),
];

async function replayHeader(config: object, env: Readonly<Record<string, string>>, raw: string, shown: string) {
  const cut = Math.floor(raw.length / 2);
  const run = await replay({
    env: { ...env, GW_REGION: 'us-east-1' }, policy: true,
    answers: { 'config/read': configRead(() => config) },
    turnsByPrompt: { headers: messageTurn([raw.slice(0, cut), raw.slice(cut)]) },
  }, async (codex) => {
    const result = await playTurn(codex, 'headers');
    assert.equal(result.failure, undefined);
    assert.equal(result.events.at(-1)?.type, 'turn.completed');
    return result.published;
  });
  assert.deepEqual(Object.values(streams(run.published)), [shown]);
  assert.deepEqual(snapshots(run.published, 'Header note:'), [shown]);
  return run.callbacks;
}

test('authentication headers are protected across native environment maps and every map Codex types `RedactedString`', async (t) => {
  assert.equal(AUTH_HEADERS.length * ROUTES.length, 196);
  const shown = 'Header note: [REDACTED] via us-east-1.';
  const key = 'test-value-0000-secret-abcdef0123';
  for (const { name, config } of ROUTES) {
    for (const header of AUTH_HEADERS) await t.test(`${name} ${header}`, async () => {
      const raw = `Header note: ${key} via us-east-1.`;
      const callbacks = await replayHeader(config(header, key), { HV: key }, raw, shown);
      assert.ok(!JSON.stringify(callbacks).includes(key));
    });
  }
});

test('metadata categories stay ordinary in every map, the ones Codex types `RedactedString` included', async (t) => {
  assert.equal(METADATA_HEADERS.length * ROUTES.length, 91);
  for (const { name, config } of ROUTES) {
    for (const [header, value] of METADATA_HEADERS) await t.test(`${name} ${header}`, async () => {
      const text = `Header note: the value is ${value}.`;
      await replayHeader(config(header, value), { HV: value }, text, text);
    });
  }
  for (const { name, config } of ROUTES) {
    await t.test(`${name} short default values and the length boundary`, async () => {
      for (const [value, body] of [['1', 'step 1 of 12 passed in 1.5s.'], ['on', 'turn on logging'],
        ['1234567', 'step 1234567.'], ['12345678', 'step 12345678.']] as const) {
        const raw = `Header note: ${body}`;
        await replayHeader(config('X-Example-Features', value), { HV: value }, raw,
          value.length < 8 ? raw : raw.replace(value, '[REDACTED]'));
      }
    });
  }
  for (const [route, configuration] of ENV_ROUTES) {
    await t.test(`${route} blank values and invalid names`, async () => {
      const ordinary = 'Header note: qZ and two words.';
      for (const [header, value] of [['X-Version-Key', 'qZ'], ['X-Version-Key', ' '],
        ['X-Version-Key', '   qZ   '], ['invalid key', 'qZ']] as const) {
        await replayHeader(configuration(header), { HV: value }, ordinary, value.length >= 8 ? ordinary.replace('qZ', '[REDACTED]') : ordinary);
      }
    });
  }
});

test('credential-name substrings never mask short ordinary header values', async (t) => {
  const flags = [
    ['X-Bypass-Cache', '1', 'step 1 of 12 passed in 1.5s.'],
    ['X-Compass-Mode', 'on', 'turn on logging.'],
    ['X-Credit-Tier', 'gold', 'the gold tier is available.'],
  ] as const;
  assert.equal(ROUTES.length * flags.length, 21);
  for (const { name, config } of ROUTES) {
    for (const [header, value, prose] of flags) await t.test(`${name} ${header}`, async () => {
      const text = `Header note: ${prose}`;
      await replayHeader(config(header, value), { HV: value }, text, text);
    });
  }
});

test('hard-coded model-provider, MCP and OTLP headers do not learn environment variables', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'codex-header-public-control-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const text = `Header note: the home is ${home}.`;
  await replayHeader({
    model_providers: { gw: { name: 'Gateway', http_headers: { 'X-Gateway-Auth': '${HOME}' } } },
    mcp_servers: { gw: server({ 'X-MCP-Auth': 'Bearer ${HOME}' }) },
    otel: { exporter: exporter({ 'X-Collector-Key': '${HOME}' }) },
  }, { HOME: home }, text, text);
});

test('explicit native credential positions protect short values', async () => {
  await replayHeader({
    model_providers: { gw: { name: 'Gateway', env_key: 'HV', experimental_bearer_token: 'wZ' } },
    mcp_servers: { gw: { ...server({}), bearer_token_env_var: 'SHORT_MCP', oauth: { client_secret: 'uZ' } } },
  }, { HV: 'qZ', SHORT_MCP: 'mZ', CODEX_ACCESS_TOKEN: 'cZ' },
  'Header note: qZ, wZ, mZ, uZ and cZ.',
  'Header note: [REDACTED], [REDACTED], [REDACTED], [REDACTED] and [REDACTED].');
});
