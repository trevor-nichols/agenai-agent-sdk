// ------------------------------------------------------------------------------------------------
//                credentialDiscoveryOptions.test.ts - Driver policy, route diagnostics and in-memory masking
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import threads from 'node:worker_threads';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createCursorProviderDriver, type CursorProviderOptions } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, events, fakeKey, open, sessionInput, turn } from './support.js';
import { headers, injected, shell } from './support/credentialTranscript.js';
import { compatibility } from './support/recordings.js';
import { cursorSdkCallCensus } from './support/sdkCallCensus.js';

const declared = { credentialDiscovery: 'declared-only' } as const;

const routeNames = () => Object.keys(process.env).filter((name) =>
  /^(?:CURSOR_API_KEY(?:_FILE)?|GROK_BUILD_API_KEY|CURSOR_SERVICE_ACCOUNT_KEY|CURSOR_AGENT_SOCKET|INFERENCE_PROXY_JWT)$/iu.test(name));

const inherited = Object.fromEntries(routeNames().map((name) => [name, process.env[name]]));
test.beforeEach(() => {
  for (const name of routeNames()) delete process.env[name];
});
test.afterEach(() => {
  for (const name of routeNames()) delete process.env[name];
  Object.assign(process.env, inherited);
});

test('an invalid policy fails at the factory without reading other inputs or reflecting the value', () => {
  let accessed = false;
  for (const credentialDiscovery of [null, false, 0, '', 'declared', injected, { toString() { accessed = true; } }]) {
    assert.throws(() => createCursorProviderDriver({
      credentialDiscovery, get credentials() { accessed = true; return 'harness-login'; },
      async sdk() { accessed = true; return createScriptedCursorSdk(compatibility); },
    } as CursorProviderOptions), { name: 'TypeError', message: 'Invalid Cursor credential discovery mode.' });
  }
  assert.equal(accessed, false);
});

test('the driver captures policy once, even across repeated missing-peer materializations', async () => {
  let reads = 0;
  const driver = createCursorProviderDriver({
    get credentialDiscovery() { return ++reads === 1 ? 'declared-only' as const : 'ambient' as const; },
    async sdk() { throw new Error('fixture missing peer'); },
  });
  assert.equal(reads, 1);
  for (let i = 0; i < 2; i++) {
    const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
    try {
      const readiness = await registry.checkReadiness(definition.instanceId);
      assert.equal(readiness.status, 'missing_executable');
      const data = readiness.diagnostics?.data as Record<string, unknown>;
      assert.equal(data.maskingMode, 'declared-only');
      assert.equal(data.authSourceUndetermined, true);
    } finally { await registry.dispose(); }
  }
  assert.equal(reads, 1);
});

for (const phase of ['load', 'version']) test(`declared-only masks ${phase} errors before any display callback`, async () => {
  const before = 'fixture-old-service-3930';
  const after = 'fixture-new-service-3931';
  const proxy = 'fixture-rotated-proxy-3932';
  Object.assign(process.env, { CURSOR_SERVICE_ACCOUNT_KEY: before, grok_build_api_key: injected, CuRsOr_ApI_kEy: fakeKey });
  const seen: string[] = [];
  const fail = (): never => {
    process.env.CURSOR_SERVICE_ACCOUNT_KEY = after;
    process.env.INFERENCE_PROXY_JWT = ' ' + proxy + ' ';
    throw new Error(`fixture failure ${before} ${injected} ${fakeKey} ${after} ${proxy}`);
  };
  const driver = createCursorProviderDriver({ ...declared, credentials: 'harness-login',
    async sdk() {
      if (phase === 'load') fail();
      const port = cursorSdkCallCensus(createScriptedCursorSdk(compatibility));
      return { ...port, get version(): string { return fail(); } };
    },
    displayPolicy(text) { seen.push(text); return text; },
  });
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  try {
    const ready = await registry.checkReadiness(definition.instanceId);
    const expected = 'fixture failure' + ' [REDACTED]'.repeat(5);
    assert.equal(ready.status, phase === 'load' ? 'missing_executable' : 'ready');
    if (phase === 'load') {
      const instance = registry.requireInstance(definition.instanceId);
      await assert.rejects(async () => instance.adapter.createSession(sessionInput), { message: expected });
    }
    assert(seen.includes(expected));
    for (const value of [before, after, injected, fakeKey, proxy]) assert(!JSON.stringify([ready, seen]).includes(value));
  } finally { await registry.dispose(); }
});

for (const version of ['1.4.2', '1.5.3', '1.6.0']) test(`successful startup masks all applicable ${version} inputs across rotations`, async () => {
  const values = (phase: string) => ({
    CURSOR_API_KEY: 'fixture-cursor-' + phase, GroK_BUILD_API_KEY: 'fixture-grok-' + phase,
    CURSOR_SERVICE_ACCOUNT_KEY: 'fixture-service-' + phase, INFERENCE_PROXY_JWT: 'fixture-proxy-' + phase,
  });
  const before = values('before'), loaded = values('loaded'), settled = values('settled');
  const printed = [before, loaded, settled].flatMap((group) => Object.values(group)).join(' ');
  const expected = [before, loaded, settled].flatMap((group) => [
    '[REDACTED]', version === '1.4.2' ? group.GroK_BUILD_API_KEY : '[REDACTED]',
    version === '1.6.0' ? '[REDACTED]' : group.CURSOR_SERVICE_ACCOUNT_KEY, '[REDACTED]',
  ]).join(' ');
  Object.assign(process.env, before);
  const seen: string[] = [];
  const sdk = createScriptedCursorSdk(compatibility);
  const driver = createCursorProviderDriver({ ...declared, credentials: 'harness-login',
    async sdk() {
      Object.assign(process.env, loaded);
      const port = cursorSdkCallCensus({ ...sdk, Cursor: { ...sdk.Cursor, models: { async list() { throw new Error(printed); } } } });
      return { ...port, get version() { Object.assign(process.env, settled); return version; } };
    },
    displayPolicy(text) { seen.push(text); return text; },
  });
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  try {
    const ready = await registry.checkReadiness(definition.instanceId);
    assert.equal(ready.status, 'unavailable');
    assert.equal(ready.reason?.message, expected);
    const data = ready.diagnostics?.data as Record<string, unknown>;
    assert.equal(data.authVariable, version === '1.4.2' ? 'CURSOR_API_KEY' : 'GroK_BUILD_API_KEY');
    assert(seen.includes(expected));
    await assert.rejects(async () => registry.requireInstance(definition.instanceId).configuration!.listConfiguration(), { message: expected });
    assert(!seen.includes(printed));
  } finally { await registry.dispose(); }
});

for (const credentialDiscovery of ['declared-only', 'ambient', undefined] as const)
for (const phase of ['load', 'version'])
test(`${credentialDiscovery ?? 'default'} preserves readiness on an uninspectable SDK ${phase} error`, async () => {
  const port = cursorSdkCallCensus(createScriptedCursorSdk(compatibility));
  const fail = (): never => {
    throw Object.defineProperty(new Error('unreadable ' + phase), 'code', {
      enumerable: true, get() { throw new Error('unreadable error property'); },
    });
  };
  const driver = createCursorProviderDriver({ ...(credentialDiscovery ? { credentialDiscovery } : {}), credentials: { apiKey: fakeKey },
    async sdk() {
      if (phase === 'load') fail();
      return { ...port, get version(): never { return fail(); } };
    },
  });
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  try {
    const ready = await registry.checkReadiness(definition.instanceId);
    assert.equal(ready.status, phase === 'load' ? 'missing_executable' : 'ready');
    assert.equal(ready.version, undefined);
    if (phase === 'load') {
      assert.equal(ready.reason?.code, 'cursor_sdk_not_installed');
      const instance = registry.requireInstance(definition.instanceId);
      await assert.rejects(async () => instance.adapter.createSession(sessionInput),
        { name: 'CursorFailure', message: 'The Cursor SDK is unavailable.' });
    }
  } finally { await registry.dispose(); }
});

for (const [version, environment, source, variable] of [
  ['1.4.2', { cursor_api_key: injected }, 'stored_login'],
  ['1.5.3', { cursor_api_key: injected }, 'environment', 'cursor_api_key'],
  ['1.5.3', { GROK_BUILD_API_KEY: ' ', grok_build_api_key: injected, CURSOR_API_KEY: fakeKey }, 'environment', 'grok_build_api_key'],
  ['1.6.0', { CURSOR_API_KEY_FILE: '/fixture/no-file', GROK_BUILD_API_KEY: injected }, 'environment', 'GROK_BUILD_API_KEY'],
  ['1.6.0', { CURSOR_API_KEY_FILE: '/fixture/no-file' }],
  ['1.6.0', { CURSOR_SERVICE_ACCOUNT_KEY: injected }],
  ['1.6.0', { CURSOR_AGENT_SOCKET: '/fixture/no-socket' }],
  ['1.6.0', {}],
  ['unidentified', {}],
] as const) test(`declared-only route for ${version} with ${Object.keys(environment).join(', ') || 'no overrides'}`, async () => {
  Object.assign(process.env, environment);
  const sdk = createScriptedCursorSdk({ ...compatibility, version });
  const { registry } = await open({ ...declared, credentials: 'harness-login', sdk: async () => sdk });
  try {
    const data = (await registry.checkReadiness(definition.instanceId)).diagnostics?.data as Record<string, unknown>;
    assert.equal(data.maskingMode, 'declared-only');
    assert.equal(data.authSource, source);
    assert.equal(data.authVariable, variable);
    assert.equal(data.authSourceUndetermined, source === undefined ? true : undefined);
    assert(!JSON.stringify(data).includes(injected));
  } finally { await registry.dispose(); }
});

test('declared-only protects in-memory values across split output, tools, display callbacks and catalog labels', async () => {
  const extra = 'declared-fixture-4820';
  const env = { cursor_api_key: 'fixture-lowercase-4821', GROK_BUILD_API_KEY: 'fixture-prefix-4822',
    CURSOR_SERVICE_ACCOUNT_KEY: 'fixture-service-4823', INFERENCE_PROXY_JWT: 'fixture-proxy-4824' };
  Object.assign(process.env, env);
  const values = [fakeKey, injected, extra, ...Object.values(env)];
  const printed = values.join(' ') + ' ordinary';
  const expected = values.map(() => '[REDACTED]').join(' ') + ' ordinary';
  const sdk = createScriptedCursorSdk({ ...compatibility, version: '1.6.0', rows: [
    shell(printed), ...[printed.slice(0, 10), printed.slice(10)].map((text) =>
      ({ source: 'delta', payload: { type: 'text-delta', text } } as const)),
  ] });
  const seen: string[] = [];
  const { registry, instance } = await open({ ...declared, mcpServers: headers('Bearer', injected), extraSecretValues: [extra],
    sdk: async () => ({ ...sdk, Cursor: { ...sdk.Cursor, models: { async list() {
      return [{ id: 'auto', displayName: 'Auto' }, { id: 'custom', displayName: printed }];
    } } } }),
    displayPolicy(text) { seen.push(text); return text; } });
  try {
    const ready = await registry.checkReadiness(definition.instanceId);
    assert.equal(ready.status, 'ready');
    const data = ready.diagnostics?.data as Record<string, unknown>;
    assert.deepEqual([data.authSource, data.maskingMode], ['api_key_option', 'declared-only']);
    const catalog = await instance.configuration!.listConfiguration();
    assert(JSON.stringify(catalog).includes(expected));
    const session = await instance.adapter.createSession(sessionInput);
    const outputs = events(await collect(session.startTurn(turn).outputs));
    for (const stream of ['assistant_text', 'command_output']) {
      assert.equal(outputs.flatMap((row) => row.type === 'content.delta' && row.payload.streamKind === stream ? [row.payload.delta] : []).join(''), expected);
    }
    assert(seen.includes(expected));
    const publicData = JSON.stringify([seen, catalog, ready, outputs]);
    for (const value of values) assert(!publicData.includes(value));
    assert.equal(sdk.calls.create[0]?.apiKey, fakeKey);
  } finally { await registry.dispose(); }
});

for (const key of ['grok_build_api_key', 'CURSOR_SERVICE_ACCOUNT_KEY']) test(`a change to ${key} prevents dispatch`, async () => {
  process.env[key] = injected;
  const sdk = createScriptedCursorSdk({ ...compatibility, version: '1.6.0' });
  const { registry, instance } = await open({ ...declared, credentials: 'harness-login', sdk: async () => sdk });
  try {
    process.env[key] = fakeKey;
    assert.equal((await registry.checkReadiness(definition.instanceId)).status, 'unavailable');
    await assert.rejects(async () => instance.adapter.createSession(sessionInput), /route changed/u);
    assert.deepEqual(sdk.calls.create, []);
  } finally { await registry.dispose(); }
});

for (const source of ['worker', 'inline URL']) test(`declared-only still warns about a failed ${source}`, async (t) => {
  const invalid = 'https://[unparseable-declared/test-value-0000-credential';
  const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  const encrypted = String(key.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: injected }));
  const Original = threads.Worker;
  threads.Worker = new Proxy(Original, { construct() { throw new Error('fixture worker unavailable'); } });
  syncBuiltinESMExports();
  t.after(() => { threads.Worker = Original; syncBuiltinESMExports(); });
  const warnings: string[] = [];
  const sdk = createScriptedCursorSdk(compatibility);
  const inputs = source === 'worker' ? { extraSecretValues: [encrypted, injected] }
    : { extraSecretValues: [invalid], mcpServers: { probe: { url: invalid } } };
  const { registry, instance } = await open({ ...declared, sdk: async () => sdk, ...inputs,
    onDiagnostic(entry) { warnings.push(entry.reasonCode); } });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const rows = events(await collect(session.startTurn(turn).outputs));
    const code = source === 'worker' ? 'cursor_credential_discovery_timeout' : 'cursor_mcp_credential_url_untraced';
    assert(warnings.includes(code));
    assert.deepEqual(rows.flatMap((row) => row.type === 'runtime.warning' ? [row.payload.code] : []), [code]);
  } finally { await registry.dispose(); }
});
