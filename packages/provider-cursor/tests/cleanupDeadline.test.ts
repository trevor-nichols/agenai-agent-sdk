// ------------------------------------------------------------------------------------------------
//                cleanupDeadline.test.ts - Close and disposal return by their own deadline, owing the rest
// ------------------------------------------------------------------------------------------------
// Deadlines run under fake time and are checked one millisecond before and at them, with every
// cleanup outcome checked, a repeated call's included.

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { SdkAuthStatus } from '@cursor/sdk';
import { createCursorProviderDriver, type CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { definition, fakeKey, sessionInput } from './support.js';
import { local } from './support/installed.js';
import { compatibility } from './support/recordings.js';

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const drain = async () => { for (let round = 0; round < 12; round++) await settle(); };
function observed<T>(work: unknown) {
  const state: { value?: T; settled: boolean } = { settled: false };
  void Promise.resolve(work as Promise<T>).then((value) => { state.value = value; state.settled = true; });
  return state;
}
async function tick(t: TestContext, ms: number) { t.mock.timers.tick(ms); await drain(); }
const guardKey = Symbol.for('@agen-ai/provider-cursor/rejection-guard');

for (const mode of ['deadline', 'waiting', 'disposal'] as const) {
  test(`a freshly reserved SDK run reports its cancel only after an application close leaves (${mode})`, async (t) => {
    const app = await local(t, async () => {});
    const sent = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const outcomes: string[] = [];
    const list = app.platform.listRuns.bind(app.platform);
    app.platform.listRuns = async (...args) => {
      const page = await list(...args);
      for (const run of page.items) {
        const cancel = run.cancel.bind(run);
        run.cancel = async (...args) => {
          sent.resolve();
          await release.promise;
          return cancel(...args);
        };
      }
      return page;
    };
    const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, sdk: app.sdk, settingSources: [],
      limits: { closeTimeoutMs: mode === 'deadline' ? 1 : 30_000 },
      onDiagnostic({ reasonCode, fieldPath }) { if (fieldPath === 'run.cancel') outcomes.push(reasonCode); },
    }).materialize(definition);
    try {
      const session = await instance.adapter.createSession(app.input);
      const close = mode === 'disposal' ? instance.dispose() : session.close({ reason: 'other' });
      if (mode === 'deadline') assert.deepEqual(await close, { cleanup: 'owed' });
      await sent.promise;
      assert.deepEqual(outcomes, []);
      release.resolve();
      if (mode !== 'deadline') assert.deepEqual(await close, { cleanup: 'completed' });
      assert.deepEqual(await instance.dispose(), { cleanup: 'completed' });
      assert.deepEqual(outcomes, mode === 'deadline' ? ['cursor_unawaited_call_completed'] : []);
    } finally { release.resolve(); await instance.dispose(); }
  });
}

// An instance whose agent closes fail `failures` times, and otherwise wait for `release`.
function closing(failures: number) {
  const sdk = createScriptedCursorSdk(compatibility);
  const release = Promise.withResolvers<void>();
  let attempts = 0;
  const driver = createCursorProviderDriver({ settingSources: [], credentials: { apiKey: fakeKey },
    limits: { closeTimeoutMs: 1_000, disposeTimeoutMs: 2_000 },
    sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async create(options) {
      const agent = await sdk.Agent.create(options);
      return { ...agent, async [Symbol.asyncDispose]() {
        if (++attempts <= failures) throw new Error('scripted close failure');
        await release.promise;
        await agent[Symbol.asyncDispose]();
      } };
    } } }) });
  return { sdk, driver, release, attempts: () => attempts };
}

test('a close returns owed exactly at its deadline, and Cursor\'s close goes on owned past it', async (t) => {
  const { driver, release } = closing(0);
  const instance = await driver.materialize(definition);
  const session = await instance.adapter.createSession(sessionInput);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = observed(session.close({ reason: 'other' }));
  const joined = observed(session.close({ reason: 'other' }));
  await tick(t, 999);
  assert.equal(first.settled, false);
  await tick(t, 1);
  assert.deepEqual(first, { settled: true, value: { cleanup: 'owed' } });
  assert.deepEqual(joined, { settled: true, value: { cleanup: 'owed' } });
  release.resolve();
  await drain();
  assert.deepEqual(await session.close({ reason: 'other' }), { cleanup: 'completed' });
  assert.deepEqual(await instance.dispose(), { cleanup: 'completed' });
});

test('a disposal returns owed exactly at its deadline, seals only when the work it owes is done', async (t) => {
  const { driver, release } = closing(0);
  const instance = await driver.materialize(definition);
  await instance.adapter.createSession(sessionInput);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = observed(instance.dispose());
  await tick(t, 1_999);
  assert.equal(first.settled, false);
  await tick(t, 1);
  assert.deepEqual(first, { settled: true, value: { cleanup: 'owed' } });
  assert.notEqual((globalThis as Record<symbol, unknown>)[guardKey], undefined, 'the guards stay held while work is owed');
  const joined = observed(instance.dispose());
  release.resolve();
  await drain();
  assert.deepEqual(joined, { settled: true, value: { cleanup: 'completed' } });
  assert.deepEqual(await instance.dispose(), { cleanup: 'completed' });
});

// Session A's first close fails while session B's is held, so disposal is still running when the
// user retries A's close; disposal joins that retry and owes nothing once it succeeds.
test('a disposal waits for a user\'s close retry started after its own close failed', async () => {
  const sdk = createScriptedCursorSdk(compatibility);
  const held = Promise.withResolvers<void>();
  const attempts = [0, 0];
  let created = 0;
  const driver = createCursorProviderDriver({ settingSources: [], credentials: { apiKey: fakeKey },
    sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async create(options) {
      const agent = await sdk.Agent.create(options);
      const index = created++;
      return { ...agent, async [Symbol.asyncDispose]() {
        attempts[index]!++;
        if (index === 0 && attempts[0] === 1) throw new Error('scripted close failure');
        if (index === 1) await held.promise;
        await agent[Symbol.asyncDispose]();
      } };
    } } }) });
  const instance = await driver.materialize(definition);
  const first = await instance.adapter.createSession(sessionInput);
  await instance.adapter.createSession({ ...sessionInput, sessionId: 'session:second' as typeof sessionInput.sessionId });
  const disposing = observed(instance.dispose());
  await drain();
  assert.deepEqual(attempts, [1, 1]);
  const retry = observed(first.close({ reason: 'other' }));
  await drain();
  assert.deepEqual(retry, { settled: true, value: { cleanup: 'completed' } });
  assert.equal(disposing.settled, false);
  held.resolve();
  await drain();
  assert.deepEqual(disposing, { settled: true, value: { cleanup: 'completed' } });
  assert.deepEqual(attempts, [2, 1]);
});

test('a disposal waits for a sent logout whose caller stopped waiting', async () => {
  const sdk = createScriptedCursorSdk(compatibility);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let status: SdkAuthStatus = { status: 'logged-in', backendUrl: 'https://api2.cursor.sh', apiKeyExpiresAtMs: Date.now() + 120_000 };
  const port: CursorSdkModule = { ...sdk, getDefaultSdkAuthPath: () => '/tmp/cursor-scripted-auth-deadline-logout/auth.json',
    Cursor: { ...sdk.Cursor, auth: {
      async status() { return status; },
      async login() { throw new Error('This test signs out only.'); },
      async logout() { entered.resolve(); await release.promise; status = { status: 'logged-out' }; },
    } } };
  const instance = await createCursorProviderDriver({ settingSources: [], credentials: 'harness-login', sdk: async () => port }).materialize(definition);
  const auth = instance.adapter.authentication;
  if (auth.kind !== 'supported' || !auth.signOut) throw new Error('sign-out required');
  const controller = new AbortController();
  const signingOut = auth.signOut({ signal: controller.signal });
  await entered.promise;
  controller.abort();
  assert.equal((await signingOut).status, 'accepted');
  const disposing = observed(instance.dispose());
  await drain();
  assert.equal(disposing.settled, false);
  assert.notEqual((globalThis as Record<symbol, unknown>)[guardKey], undefined);
  release.resolve();
  await drain();
  assert.deepEqual(disposing, { settled: true, value: { cleanup: 'completed' } });
});
