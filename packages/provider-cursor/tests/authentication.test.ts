// ------------------------------------------------------------------------------------------------
//                authentication.test.ts - Browser ownership and exact settlement through public ports
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { SdkAuthStatus, SdkLoginOptions } from '@cursor/sdk';
import { createCursorProviderDriver, type CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk, loadCursorFixture } from '../src/testing/index.js';
import { collect, definition, open, sessionInput } from './support.js';

const fixture = await loadCursorFixture();
const nativeUrl = 'https://cursor.com/login?challenge=obviously-fake-challenge';
const loggedOut = { status: 'logged-out' } as const;
const loggedIn = { status: 'logged-in', backendUrl: 'https://api2.cursor.sh', apiKeyExpiresAtMs: Date.now() + 120_000 } as const;

function account() {
  const sdk = createScriptedCursorSdk(fixture);
  let status: SdkAuthStatus = loggedOut;
  const result = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<SdkLoginOptions>();
  let loginCalls = 0;
  let logoutCalls = 0;
  const port: CursorSdkModule = {
    ...sdk,
    getDefaultSdkAuthPath: () => '/tmp/cursor-scripted-auth-owner/auth.json',
    Cursor: { ...sdk.Cursor, auth: {
      async status() { return status; },
      async login(options = {}) {
        loginCalls++;
        entered.resolve(options);
        await result.promise;
        if (options.signal?.aborted) throw new DOMException('Canceled', 'AbortError');
        status = loggedIn;
        return { apiKey: 'PRIVATE_SCRIPTED_LOGIN_RESULT_NOT_REAL', apiKeyExpiresAtMs: loggedIn.apiKeyExpiresAtMs };
      },
      async logout() { logoutCalls++; status = loggedOut; },
    } },
  };
  return { port, sdk, result, entered,
    setStatus: (value: SdkAuthStatus) => { status = value; },
    counts: () => ({ loginCalls, logoutCalls }),
  };
}

const progress = (row: Awaited<ReturnType<typeof collect>>) => row.flatMap((output) =>
  output.kind === 'authentication' ? [output.progress.status] : []);

test('a pre-aborted raw login leaves its ID and the account available for immediate reuse', async () => {
  const fake = account();
  const instance = await createCursorProviderDriver({ credentials: 'harness-login', sdk: async () => fake.port }).materialize(definition);
  try {
    const auth = instance.adapter.authentication;
    if (auth.kind !== 'supported') throw new Error('Missing login.');
    const input = { attemptId: 'attempt:browser', flow: 'browser' } as const;
    const skipped = auth.start({ ...input, signal: AbortSignal.abort() });
    const running = auth.start(input);
    fake.result.resolve();
    assert.deepEqual((await Promise.all([collect(skipped), collect(running)])).map(progress), [['canceled'], ['completed']]);
    assert.deepEqual(fake.counts(), { loginCalls: 1, logoutCalls: 0 });
  } finally { fake.result.resolve(); await instance.dispose(); }
});

test('one login owns the SDK auth path across instances while readiness and catalog remain independent', async () => {
  const fake = account();
  const a = await open({ credentials: 'harness-login', sdk: async () => fake.port });
  const b = await open({ credentials: 'harness-login', sdk: async () => fake.port });
  try {
    assert.equal((await a.registry.checkReadiness(definition.instanceId)).status, 'missing_credentials');
    const auth = a.instance.adapter.authentication;
    const peer = b.instance.adapter.authentication;
    if (auth.kind !== 'supported' || peer.kind !== 'supported') throw new Error('Missing login.');
    const attempt = { attemptId: 'attempt:browser', flow: 'browser' } as const;
    const reader = auth.start(attempt)[Symbol.asyncIterator]();
    const firstOutput = reader.next();
    const native = await fake.entered.promise;
    assert.equal(native.openBrowser, false);
    assert.equal(Object.hasOwn(native, 'store'), false);
    native.onLoginUrl?.(nativeUrl);
    const waiting = await firstOutput;
    assert.deepEqual(waiting.value?.progress.interaction, { kind: 'browser', url: nativeUrl });
    assert.equal((await b.registry.checkReadiness(definition.instanceId)).status, 'missing_credentials');
    assert.deepEqual((await b.instance.configuration!.listConfiguration()).fields.map(({ key }) => key), ['auto-review', 'model', 'model-param.effort']);
    assert.deepEqual(progress(await collect(peer.start({ ...attempt, attemptId: 'attempt:concurrent' }))), ['failed']);
    assert.equal((await peer.signOut!()).status, 'failed');
    fake.result.resolve();
    const completed = await reader.next();
    assert.equal(completed.value?.progress.status, 'completed');
    assert.equal(JSON.stringify(completed).includes('PRIVATE_SCRIPTED_LOGIN_RESULT'), false);
    assert.equal((await reader.next()).done, true);
    assert.equal((await a.registry.checkReadiness(definition.instanceId)).status, 'ready');
    const session = await a.instance.adapter.createSession(sessionInput);
    assert.equal(Object.hasOwn(fake.sdk.calls.create[0]!, 'apiKey'), false);
    await session.close({ reason: 'other' });
    assert.equal((await auth.signOut!()).status, 'completed');
    assert.equal((await a.registry.checkReadiness(definition.instanceId)).status, 'missing_credentials');
    assert.deepEqual(fake.counts(), { loginCalls: 1, logoutCalls: 1 });
  } finally { fake.result.resolve(); await Promise.all([a.registry.dispose(), b.registry.dispose()]); }
});

for (const timing of ['before URL', 'after URL', 'expired'] as const) {
  test(`cancellation ${timing} waits for Cursor and preserves a signed-out store`, async () => {
    const fake = account();
    const { registry, instance } = await open({ credentials: 'harness-login', sdk: async () => fake.port });
    try {
      const auth = instance.adapter.authentication;
      if (auth.kind !== 'supported') throw new Error('Missing login.');
      const controller = new AbortController();
      const attemptId = 'attempt:cancel';
      const reader = auth.start({ attemptId, flow: 'browser', signal: controller.signal })[Symbol.asyncIterator]();
      const firstOutput = reader.next();
      const native = await fake.entered.promise;
      if (timing === 'after URL') {
        native.onLoginUrl?.(nativeUrl);
        assert.equal((await firstOutput).value?.progress.status, 'awaiting_user');
      }
      const first = auth.cancel({ attemptId, ...(timing === 'expired' ? { reason: 'timeout' as const } : {}) });
      const repeated = auth.cancel({ attemptId });
      const terminalRead = timing === 'after URL' ? reader.next() : firstOutput;
      controller.abort();
      assert.equal(native.signal?.aborted, true);
      assert.equal(await Promise.race([first, Promise.resolve('entered SDK call')]), 'entered SDK call');
      fake.result.resolve();
      assert.deepEqual(await Promise.all([first, repeated]), [{ status: 'completed' }, { status: 'completed' }]);
      const terminal = await terminalRead;
      assert.equal(terminal.value?.progress.status, timing === 'expired' ? 'expired' : 'canceled');
      assert.equal((await reader.next()).done, true);
      assert.equal((await registry.checkReadiness(definition.instanceId)).status, 'missing_credentials');
      assert.deepEqual(fake.counts(), { loginCalls: 1, logoutCalls: 0 });
    } finally { fake.result.resolve(); await registry.dispose(); }
  });
}

test('expired and unrecognized status evidence never counts as an authenticated SDK account', async () => {
  const fake = account();
  const { registry, instance } = await open({ credentials: 'harness-login', sdk: async () => fake.port });
  try {
    fake.setStatus({ ...loggedIn, apiKeyExpiresAtMs: Date.now() - 1 });
    assert.equal((await registry.checkReadiness(definition.instanceId)).status, 'missing_credentials');
    fake.setStatus({ ...loggedIn, backendUrl: 'https://unrelated.invalid' });
    assert.equal((await registry.checkReadiness(definition.instanceId)).status, 'unavailable');
    const auth = instance.adapter.authentication;
    if (auth.kind !== 'supported') throw new Error('Missing login.');
    assert.deepEqual(progress(await collect(auth.start({ attemptId: 'attempt:blocked', flow: 'browser' }))), ['failed']);
    assert.deepEqual(fake.counts(), { loginCalls: 0, logoutCalls: 0 });
  } finally { await registry.dispose(); }
});

test('aborted instance reads settle independently of native disposal or a late SDK reply', async () => {
  const fake = account();
  const late = Promise.withResolvers<SdkAuthStatus>();
  const entered = Promise.withResolvers<void>();
  const port: CursorSdkModule = {
    ...fake.port, Cursor: { ...fake.port.Cursor, auth: {
      ...fake.port.Cursor.auth!,
      status() { entered.resolve(); return late.promise; },
    } },
  };
  const { registry, instance } = await open({ credentials: 'harness-login', sdk: async () => port });
  try {
    const controller = new AbortController();
    const read = instance.authenticationState!.read({ signal: controller.signal });
    await entered.promise;
    controller.abort();
    await assert.rejects(Promise.resolve(read), { name: 'AbortError' });
    await registry.dispose();
    late.resolve(loggedOut);
  } finally { late.resolve(loggedOut); await registry.dispose(); }
});
