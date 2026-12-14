// ------------------------------------------------------------------------------------------------
//                credentialDiscoveryLogin.test.ts - SDK login ownership and learned values across discovery modes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { SdkAuthStatus, SdkLoginOptions } from '@cursor/sdk';
import { createCursorProviderDriver, type CursorProviderDriver, type CursorProviderOptions, type CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, events, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';
import { cursorSdkCallCensus } from './support/sdkCallCensus.js';

const attempt = { attemptId: 'attempt:discovery', flow: 'browser' } as const;
const url = 'https://cursor.com/login?challenge=obviously-fake-discovery';
const loggedOut = { status: 'logged-out' } as const;
const loggedIn = { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' } as const;
const progress = (outputs: AgentProviderOutput[]) =>
  outputs.flatMap(output => output.kind === 'authentication' ? [output.progress] : []);

for (const outcome of ['success', 'abort', 'deadline', 'late success'] as const) {
  test(`declared-only leaves the browser login result with Cursor on ${outcome}`, { timeout: 10_000 }, async t => {
    if (outcome === 'deadline') t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const entered = Promise.withResolvers<SdkLoginOptions>();
    const finish = Promise.withResolvers<void>();
    let status: SdkAuthStatus = loggedOut;
    let reads = 0;
    let logouts = 0;
    const sdk = createScriptedCursorSdk(compatibility);
    const port: CursorSdkModule = { ...sdk, Cursor: { ...sdk.Cursor, auth: {
      async status() { return status; },
      async login(options = {}) {
        entered.resolve(options);
        options.onLoginUrl?.(url);
        await finish.promise;
        // Cursor can finish minting after the poll has been canceled.
        if (outcome !== 'late success') options.signal?.throwIfAborted();
        const apiKeyExpiresAtMs = Date.now() + 60_000;
        status = { ...loggedIn, apiKeyExpiresAtMs };
        return { apiKeyExpiresAtMs, get apiKey(): string {
          reads++;
          throw new Error('Only the SDK may read the login key');
        } };
      },
      async logout() { logouts++; status = loggedOut; },
    } } };
    const { registry, instance } = await open({ credentials: 'harness-login', credentialDiscovery: 'declared-only',
      settingSources: [], loginKeyName: 'fixture-browser', sdk: async () => port });
    try {
      const auth = instance.adapter.authentication;
      assert(auth.kind === 'supported');
      const readiness = async () => (await registry.checkReadiness(definition.instanceId)).status;
      assert.equal(await readiness(), 'missing_credentials');
      const controller = new AbortController();
      const reader = auth.start({ ...attempt, signal: controller.signal,
        ...(outcome === 'deadline' ? { deadlineAt: new Date(Date.now() + 100).toISOString() } : {}) })[Symbol.asyncIterator]();
      const first = await reader.next();
      assert.equal(first.done, false);
      const [waiting] = progress([first.value]);
      assert.equal(waiting?.status, 'awaiting_user');
      assert.deepEqual(waiting.interaction, { kind: 'browser', url });
      assert(waiting.providerLoginId);
      // A start abort preserves an outstanding read, but releases an idle reader.
      const result = reader.next();
      const native = await entered.promise;
      assert.equal(native.openBrowser, false);
      assert.equal(native.apiKeyName, 'fixture-browser');
      assert(!Object.hasOwn(native, 'store'));
      if (outcome === 'abort') controller.abort();
      if (outcome === 'deadline') t.mock.timers.tick(100);
      const cancel = outcome === 'late success' ? auth.cancel({ attemptId: attempt.attemptId, providerLoginId: waiting.providerLoginId }) : undefined;
      assert.equal(native.signal?.aborted, outcome !== 'success');
      assert.equal((await auth.signOut!()).error?.code, 'cursor_logout_unavailable');
      if (cancel) assert.equal(await Promise.race([cancel, Promise.resolve('pending')]), 'pending');
      finish.resolve();
      if (cancel) assert.deepEqual(await cancel, { status: 'completed' });
      const last = await result;
      assert.equal(last.done, false);
      const [settled] = progress([last.value]);
      const terminal = outcome === 'abort' ? 'canceled' : outcome === 'deadline' ? 'expired' : 'completed';
      assert.equal(settled?.status, terminal);
      assert.equal(settled.providerLoginId, waiting.providerLoginId);
      assert.equal((await reader.next()).done, true);
      if (terminal === 'completed') {
        const account = await instance.authenticationState!.read();
        assert.equal(account.status, 'authenticated');
        assert.equal(account.method, 'harness_login');
        assert.equal(await readiness(), 'ready');
        const session = await instance.adapter.createSession(sessionInput);
        assert(!Object.hasOwn(sdk.calls.create[0]!, 'apiKey'));
        await session.close({ reason: 'other' });
        assert.deepEqual(await auth.signOut!(), { status: 'completed' });
      }
      assert.equal(logouts, terminal === 'completed' ? 1 : 0);
      assert.equal((await instance.authenticationState!.read()).status, 'unauthenticated');
      assert.equal(await readiness(), 'missing_credentials');
    } finally {
      finish.resolve();
      await registry.dispose();
    }
    assert.equal(reads, 0);
  });
}

async function accountPaths(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cursor-login-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, 'store');
  const alias = join(root, 'alias');
  await mkdir(store);
  await symlink(store, alias, 'dir');
  // The file never exists. Only the canonical parent and the SDK's in-memory status are shared.
  return { direct: join(store, 'auth.json'), alias: join(alias, 'auth.json') };
}

for (const declaredFirst of [true, false]) {
  test(`same-path login ownership and masking when declared-only attaches ${declaredFirst ? 'before' : 'after'} ambient login`,
    { timeout: 15_000 }, async t => {
    const paths = await accountPaths(t);
    const ambientKey = 'fixture-ambient-login-0000';
    const declaredKey = 'fixture-sdk-owned-login-0000';
    const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    const locked = String(key.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: ambientKey }));
    const unlocked = String(key.export({ type: 'pkcs8', format: 'pem' }));
    const printed = [ambientKey, declaredKey, unlocked].join(' | ');
    const masked = ['[REDACTED]', declaredKey, '[REDACTED]'].join(' | ');
    let signedIn = false;
    const writes: string[] = [];

    function driver(credentialDiscovery?: CursorProviderOptions['credentialDiscovery']) {
      const sdk = createScriptedCursorSdk({ ...compatibility, rows: [
        { source: 'delta', payload: { type: 'text-delta', text: printed } },
      ] });
      const declared = credentialDiscovery === 'declared-only';
      const port: CursorSdkModule = { ...sdk, getDefaultSdkAuthPath: () => credentialDiscovery === 'ambient' ? paths.direct : paths.alias,
        Cursor: { ...sdk.Cursor, auth: {
          async status() { return signedIn ? loggedIn : loggedOut; },
          async login() {
            writes.push(`login:${credentialDiscovery}`);
            signedIn = true;
            return { apiKey: declared ? declaredKey : ambientKey, apiKeyExpiresAtMs: Date.now() + 60_000 };
          },
          async logout() { writes.push(`logout:${credentialDiscovery}`); signedIn = false; },
        } } };
      return createCursorProviderDriver({ credentials: 'harness-login', settingSources: [], sdk: async () => cursorSdkCallCensus(port),
        extraSecretValues: [locked], ...(credentialDiscovery ? { credentialDiscovery } : {}) });
    }

    async function attach(source: CursorProviderDriver) {
      const instance = await source.materialize(definition);
      t.after(() => instance.dispose());
      const auth = instance.adapter.authentication;
      assert(auth.kind === 'supported');
      async function echo() {
        const session = await instance.adapter.createSession(sessionInput);
        const rows = events(await collect(session.startTurn(turn).outputs));
        await session.close({ reason: 'other' });
        assert.equal(rows.findLast(row => row.type === 'turn.completed')?.payload.outcome, 'completed');
        return rows.flatMap(row => row.type === 'content.delta' ? [row.payload.delta] : []).join('');
      }
      return { source, auth, echo, dispose: () => instance.dispose() };
    }

    async function blocked(peer: Awaited<ReturnType<typeof attach>>) {
      const login = collect(peer.auth.start({ ...attempt, attemptId: 'attempt:concurrent' }));
      const logout = peer.auth.signOut!();
      assert.deepEqual(progress(await login).map(step => step.error?.code), ['cursor_login_unavailable']);
      assert.equal((await logout).error?.code, 'cursor_logout_unavailable');
    }

    const early = declaredFirst ? await attach(driver('declared-only')) : undefined;
    const ambient = await attach(driver('ambient'));
    const peer = await attach(driver());
    const login = collect(ambient.auth.start(attempt));
    if (early) await blocked(early);
    assert.deepEqual(progress(await login).map(step => step.status), ['completed']);
    const declared = early ?? await attach(driver('declared-only'));
    assert.equal(await declared.echo(), printed);
    assert.equal(await peer.echo(), masked);

    const logout = ambient.auth.signOut!();
    await blocked(declared);
    assert.deepEqual(await logout, { status: 'completed' });
    const own = collect(declared.auth.start(attempt));
    await blocked(ambient);
    assert.deepEqual(progress(await own).map(step => step.status), ['completed']);
    assert.deepEqual(writes, ['login:ambient', 'logout:ambient', 'login:declared-only']);
    assert.equal(await ambient.echo(), masked);
    assert.equal(await declared.echo(), printed);

    if (declaredFirst) await declared.dispose();
    await ambient.dispose();
    const reattached = declaredFirst ? await attach(declared.source) : declared;
    const late = await attach(ambient.source);
    assert.equal(await reattached.echo(), printed);
    assert.equal(await late.echo(), masked);
    await peer.dispose();
    await late.dispose();
    // A surviving declared-only instance must not keep the last ambient guard's values alive.
    const fresh = await attach(peer.source);
    assert.equal(await fresh.echo(), printed);
    assert.deepEqual(await reattached.auth.signOut!(), { status: 'completed' });
    const observer = await attach(ambient.source);
    assert.deepEqual(progress(await collect(fresh.auth.start(attempt))).map(step => step.status), ['completed']);
    assert.equal(await observer.echo(), masked);
    assert.equal(await reattached.echo(), printed);
  });
}
