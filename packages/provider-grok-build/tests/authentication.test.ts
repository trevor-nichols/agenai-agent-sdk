// ------------------------------------------------------------------------------------------------
//                authentication.test.ts - Credential routing over the real Grok driver and ACP peer
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Transform } from 'node:stream';
import test from 'node:test';
import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';
import type { GrokBuildCredentials } from '@agen-ai/provider-grok-build';
import type { GrokBuildJson } from '@agen-ai/provider-grok-build/testing';

import { createGrokBuildAdapterHarness, grokBuildSessionContext } from './support/grokBuildAdapterTestHarness.js';

const inherited = {
  XAI_API_KEY: 'environment-api-test-key',
  GROK_AUTH_PROVIDER_COMMAND: 'environment-external-auth-command',
  PATH: '/usr/bin:/bin',
};
const cached = { id: 'cached_token', name: 'Cached token' };
const browser = { id: 'grok.com', name: 'Sign in with Grok' };
const apiKey = { id: 'xai.api_key', name: 'API key' };
const external = { ...browser, _meta: { external_provider: true } };

for (const code of [-32603, -32003]) {
  test(`Grok authenticate error ${code} leaves credentials unknown`, async (t) => {
    let authenticationRequest: string | number | undefined;
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      provider: { processFactory(launch) {
        const child = harness.peer.processFactory(launch);
        const stdout = child.stdout.pipe(new Transform({ transform(chunk, _encoding, done) {
          const { id } = JSON.parse(String(chunk));
          const error = { code, message: 'Fixture authentication service unavailable' };
          done(null, id !== undefined && id === authenticationRequest ? `${JSON.stringify({ jsonrpc: '2.0', id, error })}\n` : chunk);
        } }));
        return { ...child, stdout };
      } },
      script: { onRequest(message) {
        if (message.method === 'authenticate') authenticationRequest = message.id;
        return undefined;
      } },
    });
    t.after(harness.cleanup);
    const instance = await harness.instance;
    const readiness = await instance.checkReadiness();
    assert.equal(readiness.status, 'unavailable');
    assert.partialDeepStrictEqual(readiness.diagnostics.data, { authentication: { signedIn: 'unknown' } });
    assert.equal((await instance.authenticationState?.read())?.status, 'unknown');
    await assert.rejects(harness.createSession(), { reasonCode: 'acp_remote_error', code });
    assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'authenticate').map(({ params }) => params),
      Array.from({ length: 3 }, () => ({ methodId: 'cached_token' })));
  });
}

test('inherited external credentials use the advertised method in readiness, state, discovery and opening', async (t) => {
  const command = 'fixture-inherited-provider';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { env: { PATH: inherited.PATH, GROK_AUTH_PROVIDER_COMMAND: command } },
    script: { initialize: (recorded) => ({ ...recorded, authMethods: [external],
      _meta: { ...recorded._meta as Record<string, GrokBuildJson>, defaultAuthMethodId: '' } }) },
  });
  t.after(harness.cleanup);
  const instance = await harness.instance;
  assert.equal((await instance.checkReadiness()).status, 'ready');
  const state = await instance.authenticationState?.read();
  assert.equal(state?.status, 'authenticated');
  assert.equal(state.method, 'external_command');
  assert.equal(instance.adapter.authentication.kind, 'unsupported');
  await harness.createSession();
  assert.equal(instance.environment.kind, 'read');
  await instance.environment.readEnvironment({
    environmentId: parseAgentEnvironmentId('inherited-external-discovery'), configuration: grokBuildSessionContext().configuration,
    workingDirectory: harness.workspaceRoot, signal: new AbortController().signal,
  });
  assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'authenticate').map(({ params }) => params),
    Array.from({ length: 4 }, () => ({ methodId: 'grok.com' })));
  assert.equal(harness.peer.launches.every(({ env }) => env.GROK_AUTH_PROVIDER_COMMAND === command), true);
});

for (const row of [
  { credentials: { apiKey: 'explicit-api-test-key' }, environment: ['explicit-api-test-key', undefined],
    method: 'xai.api_key', offered: [cached, apiKey, external], route: 'api_key', stateMethod: 'api_key' },
  { credentials: { authProviderCommand: 'explicit-external-auth-command' }, environment: [undefined, 'explicit-external-auth-command'],
    method: 'grok.com', offered: [cached, apiKey, external], route: 'auth_provider', stateMethod: 'external_command' },
  { credentials: 'harness-login', environment: [undefined, undefined],
    method: 'cached_token', offered: [cached, browser], route: 'harness_login', stateMethod: 'harness_login' },
] satisfies ReadonlyArray<{
  credentials: GrokBuildCredentials;
  environment: ReadonlyArray<string | undefined>;
  method: string;
  offered: GrokBuildJson[];
  route: string;
  stateMethod: string;
}>) {
  test(`Grok's ${row.route} route authenticates only with the selected native method`, async (t) => {
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      provider: { credentials: row.credentials, env: row.credentials === 'harness-login' ? { PATH: inherited.PATH } : inherited },
      script: { initialize: (recorded) => ({ ...recorded, authMethods: row.offered,
        _meta: { ...recorded._meta as Record<string, GrokBuildJson>, defaultAuthMethodId: 'cached_token' } }) },
    });
    t.after(harness.cleanup);
    const instance = await harness.instance;
    const readiness = await instance.checkReadiness();
    assert.equal(readiness.status, 'ready');
    assert.deepEqual(readiness.diagnostics.data, { authentication: row.credentials === 'harness-login'
      ? { route: row.route, signedIn: true } : { route: row.route } });
    assert.equal(instance.adapter.authentication.kind, row.credentials === 'harness-login' ? 'supported' : 'unsupported');
    const state = await instance.authenticationState?.read();
    assert.equal(state?.status, 'authenticated');
    if (state?.status === 'authenticated') assert.equal(state.method, row.stateMethod);
    harness.peer.received.length = 0;
    harness.peer.launches.length = 0;

    await harness.createSession();
    assert.deepEqual(harness.peer.received.filter((message) => message.method === 'authenticate').map((message) => message.params),
      [{ methodId: row.method }]);
    const env = harness.peer.launches[0]?.env;
    assert.deepEqual([env?.XAI_API_KEY, env?.GROK_AUTH_PROVIDER_COMMAND], row.environment);
  });
}

test('a session with only interactive Grok sign-in advertised fails before opening an account login', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: { initialize: (recorded) => ({ ...recorded, authMethods: [browser],
      _meta: { ...recorded._meta as Record<string, GrokBuildJson>, defaultAuthMethodId: 'grok.com' } }) },
  });
  t.after(harness.cleanup);
  await assert.rejects(harness.createSession(), (error) =>
    error instanceof Error && (
      ('reasonCode' in error && error.reasonCode === 'grok_build_login_required') || error.message.includes('grok_build_login_required')
    ));
  assert.deepEqual(harness.peer.received.map((frame) => frame.method), ['initialize']);
});

test('an explicit key is never silently replaced by a cached Grok token', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { credentials: { apiKey: 'explicit-api-test-key' } },
    script: { initialize: (recorded) => ({ ...recorded, authMethods: [cached, browser],
      _meta: { ...recorded._meta as Record<string, GrokBuildJson>, defaultAuthMethodId: 'cached_token' } }) },
  });
  t.after(harness.cleanup);
  await assert.rejects(harness.createSession(), (error) =>
    error instanceof Error && (
      ('reasonCode' in error && error.reasonCode === 'grok_build_auth_method_unavailable')
      || error.message.includes('grok_build_auth_method_unavailable')
    ));
  assert.deepEqual(harness.peer.received.map((frame) => frame.method), ['initialize']);
});

test('Grok advertises a config-file external provider independently of the environment', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    initialize: (recorded) => ({ ...recorded, authMethods: [external],
      _meta: { ...recorded._meta as Record<string, GrokBuildJson>, defaultAuthMethodId: null } }),
  } });
  t.after(harness.cleanup);
  const instance = await harness.instance;
  assert.equal((await instance.checkReadiness()).status, 'ready');
  const state = await instance.authenticationState?.read();
  assert.equal(state?.status, 'authenticated');
  assert.equal(state.method, 'external_command');
  await harness.createSession();
  assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'authenticate').map(({ params }) => params),
    Array.from({ length: 3 }, () => ({ methodId: 'grok.com' })));
  assert.ok(harness.peer.launches.every(({ env }) => env.GROK_AUTH_PROVIDER_COMMAND === undefined));
});
