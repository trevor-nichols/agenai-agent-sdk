// ------------------------------------------------------------------------------------------------
//                credentialMaps.test.ts - Headers and MCP environments: only substituted values and scheme tokens (D32, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentAccountQuotaPort } from '@agen-ai/agent-runtime';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { expectedOutputProtection } from './support/outputProtection.js';
import { assertNoCredential } from './support/planting.js';
import { streamedItems } from './support/publishedView.js';

const MCP_KEY = 'test-value-0000-mcp-key-fake';
const GATEWAY_TOKEN = 'test-gateway-token-0000-fake';
const FILE_TOKEN = 'test-file-token-0000-fake';
const ORDINARY = 'Routed through the engineering tenant on the coding tier; the reviewer agent approved, team platform, debug 1, log info. The budget is approved.';
const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_maps0001', ordinal: 0 };

/** OpenCode's reply, as an upstream error body or a model might echo the values. */
function replying(text: string): readonly OpenCodeRecordedEvent[] {
  return openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...message, text } } },
  ]);
}

/**
 * The member's configuration file as written, OpenCode's documented examples (`providers.md`, `models.md`, `agents.md`,
 * `mcp-servers.md` "Local"), and what `GET /api/config` reports for it: substituted, in OpenCode 2's shape.
 */
function configured(home: string) {
  const path = join(home, '.config', 'opencode', 'opencode.jsonc');
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  writeFileSync(join(home, 'token.txt'), FILE_TOKEN);
  writeFileSync(path, `{
  // OpenCode reads JSONC
  "provider": { "corp": { "options": { "headers": { "X-Gateway-Tenant": "engineering", "X-Debug": "1", "X-Label": "Token budget",
    "Authorization": "Bearer {env:GATEWAY_TOKEN}", "X-File": "{file:~/token.txt}", }, },
    "models": { "coder": { "headers": { "X-Model-Tier": "coding", "X-Team": "platform" } } } } },
  "agent": { "reviewer": { "request": { "headers": { "x-agent": "reviewer" } } } },
  "mcp": { "local1": { "type": "local", "command": ["true"], "environment": { "LOG_LEVEL": "info", "MCP_API_KEY": "{env:MCP_API_KEY}" } } },
}`);
  const info = {
    providers: { corp: { settings: {}, headers: { 'X-Gateway-Tenant': 'engineering', 'X-Debug': '1', 'X-Label': 'Token budget',
      Authorization: `Bearer ${GATEWAY_TOKEN}`, 'X-File': FILE_TOKEN },
      models: { coder: { headers: { 'X-Model-Tier': 'coding', 'X-Team': 'platform' } } } } },
    agents: { reviewer: { request: { body: { request: { headers: { 'x-agent': 'reviewer' } } } } } },
    mcp: { servers: { local1: { type: 'local', command: ['true'], environment: { LOG_LEVEL: 'info', MCP_API_KEY: MCP_KEY }, disabled: true } } },
  };
  return [{ type: 'document', path, info }, { type: 'directory', path: join(home, '.config', 'opencode') }];
}

function applicationHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-maps-')));
  return { home, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
    GATEWAY_TOKEN, MCP_API_KEY: MCP_KEY } };
}

test('literal header and MCP environment values stay ordinary; substituted ones, and the token after a scheme, are replaced; readiness never calls the literals complete',
  { timeout: 30_000 }, async () => {
  const { home, env } = applicationHome();
  const text = `${ORDINARY} The MCP server answered 401 for ${MCP_KEY}; gateway ${GATEWAY_TOKEN}; file ${FILE_TOKEN}.`;
  const harness = await createOpenCodeHarness({ events: [replying(text)], config: configured(home), rootSessionId: 'ses_e11507e3bffeNR1Ayg6XRkz7OK' },
    { driverConfiguration: { credentials: 'harness-login', env } });
  try {
    const session = await harness.createSession();
    assert.equal(session.binding.conversationId, 'ses_e11507e3bffeNR1Ayg6XRkz7OK', 'a session id holding "1" opens');
    const { outputs } = await collectOpenCodeTurn(session, openCodeTurn('Work'));
    assert.deepEqual(streamedItems(outputs), [`${ORDINARY} The MCP server answered 401 for [REDACTED]; gateway [REDACTED]; file [REDACTED].`]);
    for (const secret of [MCP_KEY, GATEWAY_TOKEN, FILE_TOKEN]) assertNoCredential('outputs', outputs, secret);
    // Only the application can say whether `engineering` or `platform` is a credential; it declares those that are.
    const readiness = await harness.checkReadiness();
    assert.deepEqual((readiness.diagnostics as { data?: { outputProtection?: unknown } }).data?.outputProtection,
      expectedOutputProtection('configuration_values_undeclared'));
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('header values whose written form cannot be read stay ordinary, and readiness says protection is incomplete', { timeout: 30_000 }, async () => {
  const config = [{ type: 'document', path: '/nonexistent/opencode.json', info: { providers: { corp: { headers: { 'X-Team': 'platform' } } } } }];
  const harness = await createOpenCodeHarness({ events: [replying('team platform')], config });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    assert.deepEqual(streamedItems(outputs), ['team platform']);
    const readiness = await harness.checkReadiness();
    assert.deepEqual((readiness.diagnostics as { data?: { outputProtection?: unknown } }).data?.outputProtection,
      expectedOutputProtection('configuration_values_untraced'));
  } finally {
    await harness.dispose();
  }
});

test('a configuration OpenCode does not answer is read again while the events already stream, then reported once, content-free, and readiness says so',
  { timeout: 30_000 }, async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  let streams = 0;
  const reads: number[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/api/event')) streams += 1;
    if (!path.endsWith('/api/config')) return globalThis.fetch(url, init);
    reads.push(streams);
    return new Response(JSON.stringify({ _tag: 'ServiceUnavailableError' }), { status: 503, headers: { 'content-type': 'application/json' } });
  };
  const harness = await createOpenCodeHarness({ events: [replying('done')] }, { options: { fetch, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) } });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    assert.deepEqual(streamedItems(outputs), ['done']);
    // The connection reads it three times (the session's own settings reads come after); subscribing never waits for them.
    assert.ok(reads.length >= 3, `${reads.length} reads`);
    assert.ok(reads.some((opened) => opened > 0), 'a retry ran after the event stream opened');
    assert.deepEqual(diagnostics.filter((diagnostic) => diagnostic.reasonCode === 'opencode_sign_in_routes_unread'),
      [{ reasonCode: 'opencode_sign_in_routes_unread', exitCode: null, signal: null, stderrBytes: 0 }]);
    const readiness = await harness.checkReadiness();
    assert.deepEqual((readiness.diagnostics as { data?: { outputProtection?: unknown } }).data?.outputProtection,
      expectedOutputProtection('sign_in_routes_unread'));
  } finally {
    await harness.dispose();
  }
});

test('account quota passes the guard whole: a model id that carries the instance\'s key is OpenCode\'s own, verbatim, and its labels carry no key',
  { timeout: 30_000 }, async () => {
  const key = 'sk-ant-quota-0000-fake';
  const usageLimits = { workspace: { id: 'wrk_1', name: 'Acme' }, budgets: [{ id: 'bud_1', limit: 50, spent: 1, scope: 'combined', per: 'set',
    coverage: 'models', vendors: [], picked: true, shared: false, models: [{ providerID: `corp-${key}`, modelID: `claude-${key}`, name: 'Corp', spent: 1 }] }] };
  const harness = await createOpenCodeHarness({ events: [], usageLimits },
    { driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ANTHROPIC_API_KEY: key }, credentials: 'harness-login' } });
  try {
    const quota: AgentAccountQuotaPort = harness.instance.accountQuota;
    if (quota.kind !== 'query_and_observe') throw new Error('OpenCode publishes its usage limits');
    const snapshot = await quota.query({ signal: new AbortController().signal });
    assert.ok(snapshot.state === 'available');
    assertNoCredential('quota labels', [snapshot.accountLabel, snapshot.planLabel, ...snapshot.windows.map((window) => window.label)], key);
    const budget = snapshot.windows.find((window) => window.poolId === 'opencode-console-budget');
    assert.deepEqual(budget?.applicability, { kind: 'models', modelIds: [`corp-${key}/claude-${key}`] });
  } finally {
    await harness.dispose();
  }
});

/** Header values OpenCode substitutes from the environment: secrets by default, configuration only by a name that says so. */
const HEADERS: Readonly<Record<string, Readonly<{ value: string; secret: boolean }>>> = {
  'x-goog-api-key': { value: 'goog-key-0000-0000-fake', secret: true },
  'Ocp-Apim-Subscription-Key': { value: 'apim-key-0000-0000-fake', secret: true },
  'PRIVATE-TOKEN': { value: 'gitlab-token-0000-fake', secret: true },
  'X-Figma-Token': { value: 'figma-token-0000-fake', secret: true },
  'X-Account-Key': { value: 'account-key-0000-fake', secret: true },
  'X-Custom-Route': { value: 'custom-route-0000-fake', secret: true },
  'X-Project-Passphrase': { value: 'pass-phrase-0000-fake', secret: true },
  'x-project-pwd': { value: 'pwd-value-0000-fake', secret: true },
  'X-Project-Cred': { value: 'cred-value-0000-fake', secret: true },
  'X-Account-Cookie': { value: 'cookie-value-0000-fake', secret: true },
  'OpenAI-Organization': { value: 'org-engineering', secret: false },
  'x-goog-user-project': { value: 'project-atlas', secret: false },
  'anthropic-version': { value: '2023-06-01', secret: false },
  'X-Cloud-Trace-Context': { value: 'trace-atlas-1234', secret: false },
};

type Json = Readonly<Record<string, unknown>>;

/** What a member reads of `text` in a turn whose OpenCode configuration is `written` in its file and reports `info`. */
async function readWithConfiguration(written: Json, info: Json, variables: Readonly<Record<string, string>>, text: string): Promise<readonly string[]> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-headers-')));
  const path = join(home, '.config', 'opencode', 'opencode.json');
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  writeFileSync(path, JSON.stringify(written));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), ...variables };
  const harness = await createOpenCodeHarness({ events: [replying(text)], config: [{ type: 'document', path, info }] },
    { driverConfiguration: { credentials: 'harness-login', env } });
  try {
    return streamedItems((await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'))).outputs);
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
}

const variable = (name: string) => `H_${name.replace(/[^A-Za-z]/gu, '_').toUpperCase()}`;

/** What a member reads of `text` in a turn whose OpenCode substituted each header's value from the environment. */
const readWithHeaders = (headers: Readonly<Record<string, string>>, text: string) => readWithConfiguration(
  { provider: { corp: { options: { headers: Object.fromEntries(Object.keys(headers).map((name) => [name, `{env:${variable(name)}}`])) } } } },
  { providers: { corp: { settings: {}, headers } } },
  Object.fromEntries(Object.entries(headers).map(([name, value]) => [variable(name), value])), text);

test('a header value OpenCode substitutes from the environment is a secret unless its name clearly says configuration, and never when it names '
  + 'a key, token, secret, authorization, password, signature or credential', { timeout: 30_000 }, async () => {
  const text = Object.values(HEADERS).map(({ value }) => value).join(', ');
  assert.deepEqual(await readWithHeaders(Object.fromEntries(Object.entries(HEADERS).map(([name, { value }]) => [name, value])), text),
    [Object.values(HEADERS).map(({ value, secret }) => (secret ? '[REDACTED]' : value)).join(', ')]);
});

for (const features of ['1', 'on']) {
  test(`a short value protected only by inference from its header's name (\`X-Example-Features: ${features}\`, a credential term inside a longer `
    + 'word, a short credential-named value) stays ordinary text, as configuration headers by category do; a long one is replaced', { timeout: 30_000 }, async () => {
    const headers = { 'X-Example-Features': features, 'anthropic-version': '2023-06-01', 'api-version': 'v2', 'x-datadog-trace-id': '1234567',
      'X-Bypass-Cache': '1', 'X-Compass-Mode': 'on', 'X-Credit-Tier': 'gold', 'x-api-key': 'k3y9', 'X-Custom-Route': 'custom-route-0000-fake' };
    const text = `Feature ${features} is on for turn 1 of 2, only once: anthropic-version 2023-06-01, api-version v2 (v2.1 next), `
      + 'trace 1234567 and 12345678, the gold tier, key k3y9; route custom-route-0000-fake.';
    assert.deepEqual(await readWithHeaders(headers, text), [text.replace('custom-route-0000-fake', '[REDACTED]')]);
  });
}

test('a launched server\'s references are evaluated as OpenCode substitutes them, whatever its report shows; attached, a reference '
  + 'the report still shows as written teaches nothing', async () => {
  const env = { H_PROVIDER_KEY: 'provider-key-value', H_X_API_KEY: 'unsubstituted-api-value', H_X_OTHER_TOKEN: 'substituted-token-value' };
  const text = 'provider-key-value, unsubstituted-api-value and substituted-token-value';
  const launched = openCodeConfigurationScene({ env, written: { provider: { corp: { options: { apiKey: '{env:H_PROVIDER_KEY}',
    headers: { 'x-api-key': '{env:H_X_API_KEY}', 'x-other-token': '{env:H_X_OTHER_TOKEN}' } } } } },
  report: openCodeProjectReport({ providers: { corp: { settings: { apiKey: '{env:H_PROVIDER_KEY}' },
    headers: { 'x-api-key': '{env:H_X_API_KEY}', 'x-other-token': 'substituted-token-value' } } } }) });
  try {
    assert.equal((await openCodeGuardAfter(launched, 'spawn')).redact(text), '[REDACTED], [REDACTED] and [REDACTED]');
  } finally {
    launched.dispose();
  }
  const environment = (values: Readonly<Record<string, string>>) => ({ formatter: { f: { command: ['fmt'], environment: values } } });
  const attached = openCodeConfigurationScene({ env, written: environment({ A_KEY: '{env:H_X_API_KEY}', B_TOKEN: '{env:H_X_OTHER_TOKEN}' }),
    report: openCodeProjectReport(environment({ A_KEY: '{env:H_X_API_KEY}', B_TOKEN: 'substituted-token-value' })) });
  try {
    assert.equal((await openCodeGuardAfter(attached, 'attach')).redact(text), 'provider-key-value, unsubstituted-api-value and [REDACTED]');
  } finally {
    attached.dispose();
  }
});
