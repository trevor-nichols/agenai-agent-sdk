// ------------------------------------------------------------------------------------------------
//                verifiedDestination.test.ts - Key handoff only after native route proof - Dependencies: verificationPeer
// ------------------------------------------------------------------------------------------------

import { guardedHome } from './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentInstanceId } from '@agen-ai/agent-protocol';

import { CODEX_PROVIDER_KEY } from '../src/index.js';
import { createVerifiedCodexProvider } from '../src/node/verification/discovery.js';
import { CodexAppServerClient } from '../src/node/client.js';
import { createCodexCredentialSet } from '../src/node/credentials.js';
import { createCodexDisplay } from '../src/node/displayText.js';
import { createCodexAppServerProcessTransport, type CodexAppServerPurpose } from '../src/node/processTransport.js';
import type { CodexJsonObject } from '../src/node/protocol.js';
import { codexUnknownVariant } from './support/accountQuotaNativeServer.js';
import { CODEX_TEST_BINARY } from './support/codexHarness.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { createVerificationPeer, verificationAccount, verificationModels } from './support/verificationPeer.js';
import { createVerifiedInstance } from './support/verifiedInstance.js';

const KEY = 'sk-fixture-verification-stdio-only';
const BASE = 'https://api.openai.com/v1';
const FLAGS = { openai_base_url: BASE, cli_auth_credentials_store: 'ephemeral' };
const LAUNCH = { name: { type: 'sessionFlags' }, config: FLAGS };
const CONFIG = {
  config: { ...FLAGS, model_provider: null, model_providers: {}, chatgpt_base_url: 'https://chatgpt.com/backend-api/' },
  layers: [LAUNCH, { name: { type: 'user' }, config: {} }, { name: { type: 'system' }, config: {} }],
};
const PROVIDER = { id: 'openai', name: 'OpenAI', canEdit: false, baseUrl: BASE, settings: { type: 'openai' } };
const PROVIDERS = { defaultProviderId: 'openai', canChangeDefault: false, data: [PROVIDER] };
const MISSING_METHOD = { error: { code: -32601, message: 'Unsupported method at https://private.invalid' } };
const WRONG = 'http://127.0.0.1:4444/v1';
type Reads = NonNullable<Parameters<typeof createVerificationPeer>[0]>['reads'];

function fixture(reads: Reads = {}, verifyAuthority = () => {}, purpose: CodexAppServerPurpose = 'session', learningTimeoutMs = 1_000) {
  const peer = createVerificationPeer({ reads: {
    'config/read': () => ({ result: CONFIG }),
    'modelProvider/list': () => ({ result: PROVIDERS }),
    ...reads,
  } });
  const credentials = createCodexCredentialSet({ discovery: 'declared-only', values: [KEY] });
  const display = createCodexDisplay(undefined, credentials);
  const cwd = process.env.HOME!;
  const transport = createCodexAppServerProcessTransport({
    binaryPath: CODEX_TEST_BINARY, workingDirectory: cwd, purpose, authMode: 'api_key', verifyAuthority, apiKey: () => KEY,
    env: { HOME: cwd, CODEX_HOME: process.env.CODEX_HOME }, verifiedHome: process.env.CODEX_HOME,
    startDeadline: { timeoutMs: 2_000 }, learningTimeoutMs,
    spawner(command, args, options) {
      assert.equal(JSON.stringify({ command, args, options }).includes(KEY), false);
      assert.ok(args.includes('openai_base_url="https://api.openai.com/v1"'));
      assert.ok(args.includes('cli_auth_credentials_store="ephemeral"'));
      return peer.spawn(command, args, options);
    },
  });
  let handoffs = 0;
  const client = new CodexAppServerClient({ display, transport: {
    ...transport, takeApiKey() { handoffs++; return transport.takeApiKey!(); },
  } });
  return {
    client, peer, cwd, handedOff: () => handoffs > 0,
    async refuse(expectedWrites = 0, signal?: AbortSignal) {
      await assert.rejects(settleWithin(client.initialize(signal), 'verified login refusal'), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, /private\.invalid|sk-fixture|Expected .* within/u);
        return true;
      });
      assert.equal(handoffs, expectedWrites);
      assert.equal(peer.writes('account/login/start').length, expectedWrites);
      assert.equal(peer.writes('thread/start').length, 0);
      peer.assertClosed();
    },
    async close() {
      await client.close();
      await credentials.dispose();
      peer.assertClosed();
    },
  };
}

for (const purpose of ['session', 'probe', 'environment', 'account_quota', 'login'] as const) {
  test(`a verified ${purpose} checks the native route before its only login and confirms account and destination afterwards`, async (t) => {
    const { client, peer, close, cwd } = fixture({}, undefined, purpose);
    t.after(close);
    await settleWithin(client.initialize(), 'verified login');
    const messages = peer.processes[0]!.scripted.sentMessages;
    assert.deepEqual(messages.map((frame) => 'method' in frame && frame.method), [
      'initialize', 'initialized', 'config/read', 'modelProvider/list', 'account/login/start', 'account/read',
      'config/read', 'modelProvider/list', 'configRequirements/read',
    ]);
    assert.deepEqual(peer.writes('config/read').map(({ params }) => params),
      [{ cwd, includeLayers: true }, { cwd, includeLayers: true }]);
    assert.deepEqual(peer.writes('account/login/start').map(({ params }) => params), [{ type: 'apiKey', apiKey: KEY }]);
    assert.equal(messages.filter((message) => JSON.stringify(message).includes(KEY)).length, 1);
  });
}

test('the opening keeps the verified post-login settings when native requirements exceed the opening budget', async (t) => {
  const pending = Promise.withResolvers<void>();
  const postLogin = { ...CONFIG, config: { ...CONFIG.config, model_provider: 'openai', model: 'after-login' } };
  const run = fixture({
    'config/read': ({ count }) => ({ result: count === 2 ? postLogin : CONFIG }),
    'configRequirements/read': () => ({ after: pending.promise, result: { requirements: {} } }),
  }, undefined, 'session', 60);
  t.after(run.close);
  await settleWithin(run.client.initialize(), 'requirements deadline');
  assert.deepEqual(await run.client.readOwnConfig(), postLogin);
  assert.ok(run.client.managedRequirements().refusal);
  assert.equal(run.client.takeOpeningUnread(), false);
  assert.equal(run.peer.writes('config/read').length, 2);
  pending.resolve();
});

const configuration = (change: CodexJsonObject): Reads => ({
  'config/read': () => ({ result: { ...CONFIG, config: { ...CONFIG.config, ...change } } }),
});
const provider = (change: CodexJsonObject): Reads => ({
  'modelProvider/list': () => ({ result: { ...PROVIDERS, data: [{ ...PROVIDER, ...change }] } }),
});
const failures: Record<string, Reads> = {
  'missing native home': { initialize: () => ({ result: {} }) },
  'non-string native home': { initialize: () => ({ result: { codexHome: 123 } }) },
  'relative native home': { initialize: () => ({ result: { codexHome: '.codex' } }) },
  'malformed native home': { initialize: () => ({ result: { codexHome: process.env.CODEX_HOME + '\0' } }) },
  'different native home': { initialize: () => ({ result: { codexHome: process.env.HOME! } }) },
  'unavailable configuration': { 'config/read': () => MISSING_METHOD },
  'unavailable provider list': { 'modelProvider/list': () => MISSING_METHOD },
  'no readback of the requested base': configuration({ openai_base_url: null }),
  'other provider': configuration({ model_provider: 'gateway' }),
  'redefined OpenAI provider': configuration({ model_providers: { openai: { base_url: WRONG } } }),
  'persistent storage': configuration({ cli_auth_credentials_store: 'file' }),
  'alternate login': configuration({ forced_login_method: 'chatgpt' }),
  'loopback endpoint': configuration({ openai_base_url: WRONG }),
  'missing layers': { 'config/read': () => ({ result: { config: CONFIG.config } }) },
  'conflicting project layer': { 'config/read': () => ({ result: { ...CONFIG, layers: [
    LAUNCH, { name: { type: 'project' }, config: { openai_base_url: WRONG } },
  ] } }) },
  'missing default': { 'modelProvider/list': () => ({ result: { data: [PROVIDER] } }) },
  'ambiguous provider': { 'modelProvider/list': () => ({ result: { ...PROVIDERS, data: [PROVIDER, PROVIDER] } }) },
  'custom gateway': provider({ settings: { type: 'customGateway' } }),
  'no provider URL': provider({ baseUrl: null }),
  'provider URL differs': provider({ baseUrl: WRONG }),
  'embedded credentials': provider({ baseUrl: 'https://user:password@api.openai.com/v1' }),
  'URL suffix': provider({ baseUrl: BASE + '?secret=private' }),
};

for (const [reason, reads] of Object.entries(failures)) {
  test(`no key handoff or login for ${reason}`, async (t) => {
    const run = fixture(reads);
    t.after(run.close);
    await run.refuse();
  });
}

for (const reason of ['account', 'configuration', 'provider'] as const) {
  test(`a post-login ${reason} mismatch closes the process without retry`, async (t) => {
    const run = fixture({
      'account/read': () => reason === 'account' ? { result: verificationAccount('user', 'workspace') } : undefined,
      'config/read': ({ count }) => ({ result: count === 2 && reason === 'configuration' ? { ...CONFIG, config: {} } : CONFIG }),
      'modelProvider/list': ({ count }) => ({ result: count === 2 && reason === 'provider' ? { ...PROVIDERS, data: [] } : PROVIDERS }),
    });
    t.after(run.close);
    await run.refuse(1);
  });
}

for (const field of ['userId', 'workspaceRouting'] as const) {
  test(`a later key probe with ${field} cannot report readiness or an authenticated account`, async (t) => {
    const extra: CodexJsonObject = field === 'userId' ? { userId: 'another' } : { workspaceRouting: { chatgptAccountId: 'another' } };
    const { instance } = await createVerifiedInstance(t, { key: true, reads: {
      'account/read': ({ count }) => count === 1 ? undefined : { result: {
        requiresOpenaiAuth: true, account: { type: 'apiKey' }, ...extra,
      } },
    } });
    const readiness = await instance.checkReadiness();
    assert.equal(readiness.status, 'unavailable');
    assert.equal((await instance.authenticationState!.read()).status, 'unknown');
    assert.doesNotMatch(JSON.stringify(readiness), /another/u);
  });

  test(`a verified key confirmation carrying ${field} stops before a second destination read`, async (t) => {
    const extra: CodexJsonObject = field === 'userId' ? { userId: 'someone' } : { workspaceRouting: { chatgptAccountId: 'another' } };
    const result = { requiresOpenaiAuth: true, account: { type: 'apiKey' }, ...extra };
    const run = fixture({ 'account/read': () => ({ result }) });
    t.after(run.close);
    await run.refuse(1);
    assert.equal(run.peer.writes('config/read').length, 1);
  });
}

for (const reason of ['authority changed', 'caller aborted', 'stale completion'] as const) {
  test(`no key handoff when ${reason} while the provider list was pending`, async (t) => {
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    let revoked = false;
    const run = fixture({ 'modelProvider/list': () => ({ result: PROVIDERS, after: release.promise }) },
      () => { if (revoked) throw new Error('Authority expired'); });
    t.after(run.close);
    const refusal = run.refuse(0, controller.signal);
    await waitUntil(() => run.peer.writes('modelProvider/list').length === 1, 'pre-login provider list');
    if (reason === 'authority changed') revoked = true;
    if (reason === 'caller aborted') controller.abort();
    if (reason === 'stale completion') run.peer.processes[0]!.scripted.push({
      method: 'account/login/completed', params: { loginId: null, success: true, error: null },
    });
    release.resolve();
    await refusal;
  });
}

test('a reentrant abort during the final authority check still prevents the login write', async (t) => {
  const controller = new AbortController();
  let handedOff = () => false;
  const run = fixture({}, () => { if (handedOff()) controller.abort(); });
  handedOff = run.handedOff;
  t.after(run.close);
  await assert.rejects(settleWithin(run.client.initialize(controller.signal), 'pre-write cancellation'), /abort/iu);
  assert.ok(handedOff());
  assert.equal(run.peer.writes('account/login/start').length, 0);
  run.peer.assertClosed();
});

test('a login completion with another login ID stays available and cannot authorize this key', async (t) => {
  const run = fixture({
    'account/login/start': () => ({ result: { type: 'apiKey' } }),
    'account/read': () => ({ result: { account: { type: 'apiKey' }, requiresOpenaiAuth: true } }),
  });
  t.after(run.close);
  const opening = run.client.initialize();
  await waitUntil(() => run.peer.writes('account/login/start').length === 1, 'key login');
  const { scripted } = run.peer.processes[0]!;
  const other = { method: 'account/login/completed', params: { loginId: 'unrelated', success: false, error: null } };
  scripted.push(other);
  scripted.push({ method: 'account/login/completed', params: { loginId: null, success: true, error: null } });
  await settleWithin(opening, 'login with interleaved completion');
  assert.deepEqual(await settleWithin(run.client.readMessage(), 'unrelated completion'), other);
});

test('canceling a verified instance readiness check prevents key delivery even if the pending read succeeds', async () => {
  const release = Promise.withResolvers<void>();
  const peer = createVerificationPeer({ reads: {
    'config/read': () => ({ result: CONFIG }),
    'modelProvider/list': () => ({ result: PROVIDERS, after: release.promise }),
  } });
  const { driver } = createVerifiedCodexProvider({ readAuthority: () => 'one', readApproval: () => null,
    credentials: { apiKey: KEY }, apiKeyDelivery: 'stdio-only', credentialDiscovery: 'declared-only',
    binaryPath: CODEX_TEST_BINARY, env: {}, homePath: process.env.CODEX_HOME!, catalogWorkingDirectory: process.env.HOME!, spawn: peer.spawn,
  });
  const instance = await driver.materialize({
    providerKey: CODEX_PROVIDER_KEY, instanceId: parseAgentInstanceId('cancel-key'), driverConfiguration: {},
  });
  try {
    const controller = new AbortController();
    const pending = instance.checkReadiness({ signal: controller.signal });
    await waitUntil(() => peer.writes('modelProvider/list').length === 1, 'readiness preflight');
    controller.abort();
    await assert.rejects(Promise.resolve(pending));
    release.resolve();
    await waitUntil(() => peer.processes[0]!.scripted.killed(), 'canceled probe exit');
    assert.equal(peer.writes('account/login/start').length, 0);
  } finally {
    release.resolve();
    await instance.dispose();
    peer.assertClosed();
  }
});

test('a completion for another login during preflight is preserved through verified login', async (t) => {
  const release = Promise.withResolvers<void>();
  const run = fixture({ 'modelProvider/list': () => ({ result: PROVIDERS, after: release.promise }) });
  t.after(run.close);
  const opening = run.client.initialize();
  await waitUntil(() => run.peer.writes('modelProvider/list').length === 1, 'preflight');
  const other = { method: 'account/login/completed', params: { loginId: 'unrelated', success: false, error: null } };
  run.peer.processes[0]!.scripted.push(other);
  release.resolve();
  await settleWithin(opening, 'login after unrelated completion');
  assert.deepEqual(await settleWithin(run.client.readMessage(), 'unrelated completion'), other);
});

test('verified readiness preserves an unsupported API-key variant without disclosing the native refusal', async (t) => {
  const { instance } = await createVerifiedInstance(t, { key: true, reads: {
    'account/login/start': () => ({ error: codexUnknownVariant('apiKey', ['chatgpt', 'chatgptDeviceCode', 'private-variant']) }),
  } });
  const readiness = await instance.checkReadiness();
  assert.doesNotMatch(JSON.stringify(readiness), /private-variant/u);
  assert.deepEqual([readiness.status, readiness.reason?.code], ['unavailable', 'codex_api_key_login_unsupported']);
  assert.equal((await instance.authenticationState!.read()).status, 'unknown');
});

test('a pinned session home preserves verified login readiness when signed out', async (t) => {
  const { instance } = await createVerifiedInstance(t, {
    options: { sessionHome: async () => ({ path: guardedHome()!, release: async () => {} }) },
    reads: { 'account/read': () => ({ result: { requiresOpenaiAuth: true, account: null } }) },
  });
  const readiness = await instance.checkReadiness();
  assert.equal(readiness.status, 'missing_credentials');
  assert.equal(readiness.reason?.code, 'codex_login_required');
  assert.deepEqual((readiness.diagnostics.data as CodexJsonObject).authentication,
    { route: 'harness_login', loginFlows: ['device_code', 'browser'] });
});

for (const method of ['account/read', 'model/list']) {
  test(`verified readiness classifies authentication before masking the ${method} error`, async (t) => {
    const { instance } = await createVerifiedInstance(t, { reads: {
      [method]: () => ({ error: { code: -32603, message: 'private-value',
        data: { reason: 'not authenticated', detail: 'private-details' } } }),
    } });
    const readiness = await instance.checkReadiness();
    assert.equal(readiness.status, 'missing_credentials');
    assert.equal(readiness.reason?.code, method === 'model/list' ? 'codex_auth_missing' : 'codex_login_required');
    if (method === 'account/read') assert.deepEqual((readiness.diagnostics.data as CodexJsonObject).authentication,
      { route: 'harness_login', loginFlows: ['device_code', 'browser'] });
    assert.doesNotMatch(JSON.stringify(readiness), /private-value|private-details|not authenticated/u);
  });
}

for (const timing of ['account', 'models', 'unchanged']) {
  test(`verified key probes honor account continuity through the final read (${timing})`, async (t) => {
    const signOut = () => {
      const process = run.peer.processes.at(-1)!.scripted;
      queueMicrotask(() => process.push({ method: 'account/updated', params: { authMode: null } }));
    };
    const run = await createVerifiedInstance(t, { key: true, reads: {
      'account/read': ({ count }) => {
        if (timing === 'account' && count === 2) signOut();
        return undefined;
      },
      'model/list': (call) => {
        if (timing === 'models') signOut();
        return verificationModels(call);
      },
    } });
    const readiness = await run.instance.checkReadiness();
    const authentication = await run.instance.authenticationState!.read();
    assert.deepEqual([readiness.status, authentication.status], [
      timing === 'unchanged' ? 'ready' : 'unavailable', timing === 'account' ? 'unknown' : 'authenticated',
    ]);
  });
}

for (const route of ['apiKey', 'chatgpt', 'login not required']) {
  for (const change of ['account', 'models', 'cached']) {
    test(`a verified ${route} probe cannot outlive the host revision (${change})`, async (t) => {
      const key = route === 'apiKey';
      let revision = 'initial';
      const run = await createVerifiedInstance(t, { key, options: { readAuthority: () => revision }, reads: {
        'account/read': ({ count }) => {
          if (change === 'account' && count === (key ? 2 : 1)) revision = 'rotated';
          if (route === 'login not required') return { result: { account: null, requiresOpenaiAuth: false } };
          return key ? undefined : { result: verificationAccount('user-one', 'workspace-one') };
        },
        'model/list': (call) => {
          if (change === 'models') revision = 'rotated';
          return verificationModels(call);
        },
      } });
      if (change === 'account') {
        assert.equal((await run.instance.authenticationState!.read()).status, 'unknown');
      } else {
        if (change === 'cached') {
          assert.equal((await run.instance.checkReadiness()).status, 'ready');
          revision = 'rotated';
        }
        assert.equal((await run.instance.checkReadiness()).status, 'unavailable');
      }
      assert.equal(run.peer.processes.length, 1);
      assert.deepEqual(await run.discover(), { kind: 'unavailable', reason: 'account_changed' });
    });
  }
}

for (const account of [true, false]) {
  test(`a concurrent sign-out invalidates an in-flight verified ${account ? 'account' : 'readiness'} result`, async (t) => {
    const held = Promise.withResolvers<void>();
    t.after(() => held.resolve());
    let signedOut = false;
    const run = await createVerifiedInstance(t, { reads: {
      'account/read': () => signedOut ? { result: { requiresOpenaiAuth: true, account: null } }
        : { result: verificationAccount('user-one', 'workspace-one'), ...(account && { after: held.promise }) },
      'model/list': (call) => {
        const answer = verificationModels(call);
        return account || !answer ? answer : { ...answer, after: held.promise };
      },
      'account/logout': () => { signedOut = true; return { result: {} }; },
    } });
    const authentication = run.instance.adapter.authentication;
    assert.ok(authentication.kind === 'supported' && authentication.signOut);
    const pending = account ? run.instance.authenticationState!.read() : run.instance.checkReadiness();
    await waitUntil(() => run.peer.writes(account ? 'account/read' : 'model/list').length === 1, 'the pending probe');
    assert.deepEqual(await authentication.signOut({}), { status: 'completed' });
    held.resolve();
    assert.equal((await pending).status, account ? 'unknown' : 'unavailable');
    assert.equal((await run.instance.authenticationState!.read()).status, 'unauthenticated');
  });
}
