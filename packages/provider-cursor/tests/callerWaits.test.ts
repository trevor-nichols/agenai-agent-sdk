// ------------------------------------------------------------------------------------------------
//                callerWaits.test.ts - A caller's abort ends its own wait; the sent call stays owned
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { SdkAuthStatus } from '@cursor/sdk';
import { createCursorProviderDriver, type CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, fakeKey, open, sessionInput, turn } from './support.js';
import { local } from './support/installed.js';
import { compatibility } from './support/recordings.js';

// Whether work has settled once every turn the test does not hold has run; no wall clock decides.
async function pending(work: Promise<unknown>) {
  let settled = false;
  void work.then(() => { settled = true; }, () => { settled = true; });
  for (let round = 0; round < 20 && !settled; round++) await new Promise((resolve) => setImmediate(resolve));
  return settled ? 'settled' : 'pending';
}
const selection = { key: 'auto-review', expectedCatalogRevision: 1, expectedFieldRevision: 1,
  value: { fieldKind: 'single_select', optionId: 'enabled' } } as const;

// Each diagnostic as its reason code and, when it names one, the native call.
const recorder = (diagnostics: string[]) => ({ onDiagnostic({ reasonCode, fieldPath }: { reasonCode: string; fieldPath?: string }) {
  diagnostics.push(fieldPath === undefined ? reasonCode : `${reasonCode} ${fieldPath}`);
} });
const late = (diagnostics: readonly string[]) => diagnostics.filter((code) => /^cursor_(unawaited|sdk)_/u.test(code));

function held(agent: Partial<CursorSdkModule['Agent']>, diagnostics: string[] = []) {
  const sdk = createScriptedCursorSdk(compatibility);
  const driver = createCursorProviderDriver({ settingSources: [], credentials: { apiKey: fakeKey }, ...recorder(diagnostics),
    sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, ...agent } }) });
  return { sdk, driver };
}

for (const closeFailures of [0, 2]) test(`a caller's abort ends its opening at once, and the agent Cursor returns later is closed (${closeFailures} close failures)`, async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let closes = 0;
  const { sdk, driver } = held({ async create(options) {
    entered.resolve();
    await release.promise;
    const agent = await createScriptedCursorSdk(compatibility).Agent.create(options);
    return { ...agent, async [Symbol.asyncDispose]() {
      if (++closes <= closeFailures) throw new Error('late close failed');
      sdk.calls.close.push(agent.agentId);
    } };
  } });
  const instance = await driver.materialize(definition);
  const controller = new AbortController();
  const opening = Promise.resolve(instance.adapter.createSession({ ...sessionInput, signal: controller.signal }));
  void opening.catch(() => undefined);
  await entered.promise;
  controller.abort();
  assert.equal(await pending(opening), 'settled');
  await assert.rejects(opening, /aborted/u);
  const disposing = Promise.resolve(instance.dispose());
  void disposing.catch(() => undefined);
  assert.equal(await pending(disposing), 'pending');
  release.resolve();
  assert.deepEqual(await disposing, { cleanup: closeFailures ? 'owed' : 'completed' });
  if (closeFailures) assert.deepEqual(await instance.dispose(), { cleanup: 'completed' });
  assert.equal(closes, closeFailures + 1);
  assert.deepEqual(sdk.calls.close, [compatibility.agentId]);
});

test(`a caller's abort ends its configuration change at once, and the handle Cursor returns later is closed`, async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { sdk, driver } = held({ async resume(id, options) {
    entered.resolve();
    await release.promise;
    return sdk.Agent.resume!(id, options);
  } });
  const instance = await driver.materialize(definition);
  try {
    const session = await instance.adapter.createSession(sessionInput);
    await collect(session.startTurn(turn).outputs);
    if (session.configuration.kind !== 'selectable') throw new Error('selectable configuration required');
    const controller = new AbortController();
    const changing = Promise.resolve(session.configuration.applyConfigurationSelection({ selection, signal: controller.signal }));
    await entered.promise;
    controller.abort();
    assert.equal(await pending(changing), 'settled');
    assert.equal((await changing).status, 'accepted');
    const disposing = Promise.resolve(instance.dispose());
    assert.equal(await pending(disposing), 'pending');
    release.resolve();
    assert.deepEqual(await disposing, { cleanup: 'completed' });
    assert.deepEqual(sdk.calls.close, [compatibility.agentId, compatibility.agentId]);
  } finally { release.resolve(); assert.deepEqual(await instance.dispose(), { cleanup: 'completed' }); }
});

test(`a caller's abort ends its wait for a sent archive at once, and the session stays busy until Cursor settles it`, async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { driver } = held({ async archive() { entered.resolve(); await release.promise; } });
  const instance = await driver.materialize(definition);
  try {
    const session = await instance.adapter.createSession(sessionInput);
    if (session.operations.kind !== 'supported') throw new Error('operations required');
    const controller = new AbortController();
    const invocationId = parseAgentOperationInvocationId('archive:abandoned');
    const receipt = Promise.resolve(session.operations.invokeOperation({
      invocation: { invocationId, operationId: parseAgentOperationId('cursor-archive'), expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('turn:archive'), signal: controller.signal,
    }));
    await entered.promise;
    controller.abort();
    assert.equal(await pending(receipt), 'settled');
    assert.deepEqual(await receipt, { invocationId, status: 'accepted' });
    assert.throws(() => session.startTurn(turn), /busy/u);
    const closing = Promise.resolve(session.close({ reason: 'other' }));
    assert.equal(await pending(closing), 'pending');
    release.resolve();
    assert.deepEqual(await closing, { cleanup: 'completed' });
  } finally { release.resolve(); assert.deepEqual(await instance.dispose(), { cleanup: 'completed' }); }
});

test(`a caller's abort ends its wait for a dispatched steer at once, and the steer stays the turn's`, async (t) => {
  const ready = Promise.withResolvers<void>();
  const steered = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const app = await local(t, async (send) => {
    await send({ type: 'user-message-appended', userMessage: { type: 'user_message', session_id: 'fixture-session', text: turn.parts[0].text } });
    await send({ type: 'turn-ended' });
    ready.resolve();
    await answer.promise;
  }, undefined, { async steer() { steered.resolve(); await answer.promise; return 'complete_delivered'; } });
  const session = await app.instance.adapter.createSession(app.input);
  const output = collect(session.startTurn(turn).outputs);
  try {
    await ready.promise;
    if (session.steering.kind !== 'supported') throw new Error('steering required');
    const controller = new AbortController();
    const receipt = Promise.resolve(session.steering.steerTurn({ turnId: turn.turnId, parts: [{ type: 'text', text: 'Follow up.' }], signal: controller.signal }));
    await steered.promise;
    controller.abort();
    assert.equal(await pending(receipt), 'settled');
    assert.equal((await receipt).status, 'delivery_uncertain');
    assert.equal(await pending(output), 'pending');
  } finally { answer.resolve(); await output; }
});

// `read` runs before each status read Cursor answers.
function account(logout: (signOut: () => void) => Promise<void>, diagnostics: string[] = []) {
  const sdk = createScriptedCursorSdk(compatibility);
  let status: SdkAuthStatus = { status: 'logged-in', backendUrl: 'https://api2.cursor.sh', apiKeyExpiresAtMs: Date.now() + 120_000 };
  const port: CursorSdkModule = { ...sdk, getDefaultSdkAuthPath: () => '/tmp/cursor-scripted-auth-owner/auth.json',
    Cursor: { ...sdk.Cursor, auth: {
      async status() { return status; },
      async login() { throw new Error('This test signs out only.'); },
      logout: () => logout(() => { status = { status: 'logged-out' }; }),
    } } };
  return open({ credentials: 'harness-login', sdk: async () => port, ...recorder(diagnostics) });
}

test('a sign-out Cursor does not confirm is accepted, which carries no error', async () => {
  const { registry, instance } = await account(async () => undefined);
  try {
    const auth = instance.adapter.authentication;
    if (auth.kind !== 'supported') throw new Error('login required');
    assert.deepEqual(await auth.signOut!(), { status: 'accepted' });
  } finally { await registry.dispose(); }
});

test('a sign-out joining one under way ends its own wait at abort', { timeout: 10_000 }, async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const held = await account(async (signOut) => { entered.resolve(); await release.promise; signOut(); });
  try {
    const auth = held.instance.adapter.authentication;
    if (auth.kind !== 'supported') throw new Error('login required');
    const first = Promise.resolve(auth.signOut!());
    await entered.promise;
    const controller = new AbortController();
    const second = Promise.resolve(auth.signOut!({ signal: controller.signal }));
    controller.abort();
    assert.equal(await pending(second), 'settled');
    assert.deepEqual(await second, { status: 'accepted' });
    release.resolve();
    assert.deepEqual(await first, { status: 'completed' });
  } finally { release.resolve(); await held.registry.dispose(); }
});

test(`a caller's abort ends its wait for a sent sign-out at once, and the store stays owned until Cursor settles it`, async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { registry, instance } = await account(async (signOut) => { entered.resolve(); await release.promise; signOut(); });
  try {
    const auth = instance.adapter.authentication;
    if (auth.kind !== 'supported') throw new Error('login required');
    const controller = new AbortController();
    const signingOut = Promise.resolve(auth.signOut!({ signal: controller.signal }));
    await entered.promise;
    controller.abort();
    assert.equal(await pending(signingOut), 'settled');
    assert.equal((await signingOut).status, 'accepted');
    const login = (await collect(auth.start({ attemptId: 'attempt:during-logout', flow: 'browser' })))
      .flatMap((output) => output.kind === 'authentication' ? [output.progress.status] : []);
    assert.deepEqual(login, ['failed']);
    release.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal((await auth.signOut!()).status, 'completed');
  } finally { release.resolve(); await registry.dispose(); }
});

// A sent call whose caller stopped waiting reports its outcome when it settles, never silently.
for (const outcome of ['completed', 'failed'] as const) test(`an opening whose caller left reports Cursor's late ${outcome === 'completed' ? 'agent' : 'failure'}`, async () => {
  const diagnostics: string[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { driver } = held({ async create(options) {
    entered.resolve();
    await release.promise;
    if (outcome === 'failed') throw new Error('late create failed');
    return createScriptedCursorSdk(compatibility).Agent.create(options);
  } }, diagnostics);
  const instance = await driver.materialize(definition);
  const controller = new AbortController();
  const opening = Promise.resolve(instance.adapter.createSession({ ...sessionInput, signal: controller.signal }));
  void opening.catch(() => undefined);
  await entered.promise;
  controller.abort();
  await assert.rejects(opening, /aborted/u);
  assert.deepEqual(late(diagnostics), []);
  release.resolve();
  assert.deepEqual(await instance.dispose(), { cleanup: 'completed' });
  assert.deepEqual(late(diagnostics), outcome === 'completed' ? ['cursor_unawaited_call_completed Agent.create']
    : ['cursor_unawaited_call_failed Agent.create']);
});

for (const outcome of ['completed', 'failed'] as const) test(`an archive whose caller left reports Cursor's late ${outcome === 'completed' ? 'success' : 'failure'}`, async () => {
  const diagnostics: string[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { driver } = held({ async archive() {
    entered.resolve();
    await release.promise;
    if (outcome === 'failed') throw new Error('late archive failed');
  } }, diagnostics);
  const instance = await driver.materialize(definition);
  try {
    const session = await instance.adapter.createSession(sessionInput);
    if (session.operations.kind !== 'supported') throw new Error('operations required');
    const controller = new AbortController();
    const receipt = session.operations.invokeOperation({ invocation: { invocationId: parseAgentOperationInvocationId('archive:late'),
      operationId: parseAgentOperationId('cursor-archive'), expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('turn:archive-late'), signal: controller.signal });
    await entered.promise;
    controller.abort();
    assert.equal((await receipt).status, 'accepted');
    assert.deepEqual(late(diagnostics), []);
    release.resolve();
    assert.deepEqual(await session.close({ reason: 'other' }), { cleanup: 'completed' });
    assert.deepEqual(late(diagnostics), outcome === 'completed' ? ['cursor_unawaited_call_completed Agent.archive']
      : ['cursor_unawaited_call_failed Agent.archive']);
  } finally { release.resolve(); assert.deepEqual(await instance.dispose(), { cleanup: 'completed' }); }
});

test('a dispatched steer whose caller left reports its late outcome', async (t) => {
  const diagnostics: string[] = [];
  const ready = Promise.withResolvers<void>();
  const steered = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const app = await local(t, async (send) => {
    await send({ type: 'user-message-appended', userMessage: { type: 'user_message', session_id: 'fixture-session', text: turn.parts[0].text } });
    await send({ type: 'turn-ended' });
    ready.resolve();
    await answer.promise;
  }, undefined, { async steer() { steered.resolve(); await answer.promise; return 'complete_delivered'; }, ...recorder(diagnostics) });
  const session = await app.instance.adapter.createSession(app.input);
  const output = collect(session.startTurn(turn).outputs);
  try {
    await ready.promise;
    if (session.steering.kind !== 'supported') throw new Error('steering required');
    const controller = new AbortController();
    const receipt = session.steering.steerTurn({ turnId: turn.turnId, parts: [{ type: 'text', text: 'Follow up.' }], signal: controller.signal });
    await steered.promise;
    controller.abort();
    assert.equal((await receipt).status, 'delivery_uncertain');
    assert.deepEqual(late(diagnostics), []);
  } finally { answer.resolve(); await output; }
  assert.deepEqual(late(diagnostics), ['cursor_unawaited_call_completed run.steer']);
});

test('a sent logout whose caller left reports its late outcome', async () => {
  const diagnostics: string[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { registry, instance } = await account(async (signOut) => { entered.resolve(); await release.promise; signOut(); }, diagnostics);
  try {
    const auth = instance.adapter.authentication;
    if (auth.kind !== 'supported') throw new Error('login required');
    const controller = new AbortController();
    const signingOut = auth.signOut!({ signal: controller.signal });
    await entered.promise;
    controller.abort();
    assert.equal((await signingOut).status, 'accepted');
    assert.deepEqual(late(diagnostics), []);
    release.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(late(diagnostics), ['cursor_unawaited_call_completed auth.logout']);
  } finally { release.resolve(); await registry.dispose(); }
});

test('a pre-aborted raw driver materialization never enters the SDK loader', async () => {
  let loads = 0;
  const driver = createCursorProviderDriver({ settingSources: [], sdk: async () => {
    loads++;
    throw new Error('fixture SDK loader');
  } });
  const signal = AbortSignal.abort();
  const input = { ...definition, signal };
  await assert.rejects(async () => {
    const instance = await driver.materialize(input);
    await instance.dispose();
  }, { name: 'AbortError' });
  assert.equal(loads, 0);
});

test('a raw materialization caller leaves while its SDK loader is still pending', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const loaderFinished = Promise.withResolvers<void>();
  const driver = createCursorProviderDriver({ settingSources: [], sdk: async () => {
    entered.resolve();
    await release.promise;
    loaderFinished.resolve();
    return createScriptedCursorSdk(compatibility);
  } });
  const controller = new AbortController();
  const opening = Promise.resolve(driver.materialize({ ...definition, signal: controller.signal }));
  void opening.catch(() => undefined);
  try {
    await entered.promise;
    controller.abort();
    assert.equal(await pending(opening), 'settled');
    await assert.rejects(opening, { name: 'AbortError' });
  } finally {
    release.resolve();
    await loaderFinished.promise;
    await opening.then(instance => instance.dispose(), () => undefined);
  }
});
