// ------------------------------------------------------------------------------------------------
//                lateOutcomes.test.ts - Calls a caller stopped waiting for, and their outcomes
// ------------------------------------------------------------------------------------------------
// Review 44 C, checklist item 7: a call sent on a caller's behalf reports its outcome once when its
// caller has left, an application callback's failure is the application's, a caller's abort ends
// its own wait at once while the attempt stays owned, a refused stop stays owed and is sent again,
// and an operation aborted before it starts rejects with the abort through the raw driver too.

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { SdkAuthStatus } from '@cursor/sdk';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createCursorProviderDriver, type CursorProviderOptions, type CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, events, fakeKey, open, sessionInput, turn } from './support.js';
import { local } from './support/installed.js';
import { compatibility } from './support/recordings.js';

async function pending(work: Promise<unknown>) {
  let settled = false;
  void work.then(() => { settled = true; }, () => { settled = true; });
  for (let round = 0; round < 20 && !settled; round++) await tick();
  return settled ? 'settled' : 'pending';
}
const recorder = (diagnostics: string[]): Pick<CursorProviderOptions, 'onDiagnostic'> => ({
  onDiagnostic({ reasonCode, fieldPath }) { diagnostics.push(fieldPath === undefined ? reasonCode : `${reasonCode} ${fieldPath}`); },
});
const late = (diagnostics: readonly string[]) => diagnostics.filter((code) => /^cursor_(unawaited|application)_/u.test(code));
const invocation = (operationId: string, id: string) => ({ invocationId: parseAgentOperationInvocationId(id),
  operationId: parseAgentOperationId(operationId), expectedRevision: 1, values: [] });
const materialize = (options: CursorProviderOptions) => createCursorProviderDriver(options).materialize(definition);

test('a delete whose caller left reports the initial run\'s cancel it sent', async () => {
  const sdk = createScriptedCursorSdk(compatibility);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const diagnostics: string[] = [];
  const effects: string[] = [];
  const instance = await materialize({ settingSources: [], credentials: { apiKey: fakeKey }, ...recorder(diagnostics),
    sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent,
      async listRuns(agentId: string) {
        return { items: [{ agentId, status: 'running', async cancel() { effects.push('run.cancel'); entered.resolve(); await release.promise; } }],
          nextCursor: undefined } as never;
      },
      async delete() { effects.push('Agent.delete'); },
    } }) as CursorSdkModule });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    if (session.operations.kind !== 'supported') throw new Error('operations required');
    const controller = new AbortController();
    const invoking = Promise.resolve(session.operations.invokeOperation({ invocation: invocation('cursor-delete', 'delete:left'),
      observationTurnId: parseAgentTurnId('turn:delete-left'), signal: controller.signal, onProviderExecutionStarted() {} }));
    await entered.promise;
    controller.abort();
    assert.deepEqual(await invoking, { invocationId: parseAgentOperationInvocationId('delete:left'), status: 'accepted' });
    assert.deepEqual(late(diagnostics), []);
    release.resolve();
    assert.deepEqual(await session.close({ reason: 'other' }), { cleanup: 'completed' });
    assert.deepEqual([effects, late(diagnostics)], [['run.cancel'], ['cursor_unawaited_call_completed run.cancel']]);
  } finally { release.resolve(); assert.deepEqual(await instance.dispose(), { cleanup: 'completed' }); }
});

for (const timing of ['synchronous', 'asynchronous']) test(`${timing} application output sink failing after its caller left is the application\'s, and the run's outcome is reported`, async () => {
  const sdk = createScriptedCursorSdk(compatibility);
  const diagnostics: string[] = [];
  const instance = await materialize({ settingSources: [], credentials: { apiKey: fakeKey }, ...recorder(diagnostics), sdk: async () => sdk });
  const inOutput = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  try {
    const session = await instance.adapter.createSession(sessionInput);
    await collect(session.startTurn(turn).outputs);
    if (session.operations.kind !== 'supported') throw new Error('operations required');
    const controller = new AbortController();
    const invoking = Promise.resolve(session.operations.invokeOperation({ invocation: invocation('cursor-summarize', 'sink'),
      observationTurnId: parseAgentTurnId('turn:sink'), signal: controller.signal, onProviderExecutionStarted() {},
      onOutput() {
        inOutput.resolve();
        if (timing === 'synchronous') { controller.abort(); throw new Error('application output sink failed'); }
        return held.promise.then(() => { throw new Error('application output sink failed'); });
      } }));
    await inOutput.promise;
    controller.abort();
    assert.deepEqual(await invoking, { invocationId: parseAgentOperationInvocationId('sink'), status: 'accepted' });
    held.resolve();
    assert.deepEqual(await session.close({ reason: 'other' }), { cleanup: 'completed' });
    // The started item, its closing item and the usage each still reach the sink, and each failure is reported.
    for (let round = 0; round < 100 && late(diagnostics).length < 4; round++) await tick();
    assert.deepEqual(late(diagnostics).sort(), [...Array(3).fill('cursor_application_output_failed onOutput'),
      'cursor_unawaited_call_canceled agent.summarize']);
  } finally { held.resolve(); assert.deepEqual(await instance.dispose(), { cleanup: 'completed' }); }
});

// Cursor's login mints the key after its poll without the signal; this one answers only on release.
function minting() {
  const sdk = createScriptedCursorSdk(compatibility);
  let status: SdkAuthStatus = { status: 'logged-out' };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const port: CursorSdkModule = { ...sdk, getDefaultSdkAuthPath: () => '/tmp/cursor-scripted-auth-late-login/auth.json',
    Cursor: { ...sdk.Cursor, auth: {
      async status() { return status; },
      async login(options) {
        options?.onLoginUrl?.('https://cursor.com/loginDeepControl?uuid=fixture');
        entered.resolve();
        await release.promise;
        status = { status: 'logged-in', backendUrl: 'https://api2.cursor.sh', apiKeyExpiresAtMs: Date.now() + 120_000 };
        return { apiKey: 'test-value-0000-minted-key-0000', apiKeyExpiresAtMs: Date.now() + 120_000 };
      },
      async logout() { status = { status: 'logged-out' }; },
    } } };
  return { port, entered, release };
}

test('a login cancel\'s abort ends its wait while the progress reader still awaits the login', async () => {
  const { port, entered, release } = minting();
  const diagnostics: string[] = [];
  const instance = await materialize({ settingSources: [], credentials: 'harness-login', ...recorder(diagnostics), sdk: async () => port });
  try {
    const auth = instance.adapter.authentication;
    if (auth.kind !== 'supported') throw new Error('login required');
    const outputs = collect(auth.start({ attemptId: 'attempt:late', flow: 'browser' }));
    await entered.promise;
    const controller = new AbortController();
    const canceling = Promise.resolve(auth.cancel({ attemptId: 'attempt:late', reason: 'user_requested', signal: controller.signal }));
    controller.abort();
    assert.equal(await pending(canceling), 'settled');
    assert.deepEqual(await canceling, { status: 'accepted' });
    release.resolve();
    const progress = (await outputs).flatMap((output) => output.kind === 'authentication' ? [output.progress.status] : []);
    assert.deepEqual(progress, ['awaiting_user', 'completed']);
    assert.deepEqual(late(diagnostics), []);
  } finally { release.resolve(); assert.deepEqual(await instance.dispose(), { cleanup: 'completed' }); }
});

test('a login Cursor cancels at its signal adds no failure diagnostic', async () => {
  const sdk = createScriptedCursorSdk(compatibility);
  const entered = Promise.withResolvers<void>();
  const diagnostics: string[] = [];
  const port: CursorSdkModule = { ...sdk, getDefaultSdkAuthPath: () => '/tmp/cursor-scripted-auth-canceled-login/auth.json',
    Cursor: { ...sdk.Cursor, auth: {
      async status() { return { status: 'logged-out' }; },
      async login(options) {
        options?.onLoginUrl?.('https://cursor.com/loginDeepControl?uuid=fixture');
        entered.resolve();
        await new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
        throw new Error('unreachable');
      },
      async logout() {},
    } } };
  const instance = await materialize({ settingSources: [], credentials: 'harness-login', ...recorder(diagnostics), sdk: async () => port });
  try {
    const auth = instance.adapter.authentication;
    if (auth.kind !== 'supported') throw new Error('login required');
    const outputs = collect(auth.start({ attemptId: 'attempt:canceled', flow: 'browser' }));
    await entered.promise;
    assert.deepEqual(await auth.cancel({ attemptId: 'attempt:canceled', reason: 'user_requested' }), { status: 'completed' });
    await outputs;
    assert.deepEqual(diagnostics.filter((code) => code.startsWith('cursor_sdk_') || code.startsWith('cursor_unawaited_')), []);
  } finally { assert.deepEqual(await instance.dispose(), { cleanup: 'completed' }); }
});

test('a stop Cursor refused stays owed, and close sends it again', async () => {
  const sdk = createScriptedCursorSdk(compatibility);
  const streaming = Promise.withResolvers<void>();
  const ends = Promise.withResolvers<void>();
  let cancels = 0;
  const instance = await materialize({ settingSources: [], credentials: { apiKey: fakeKey }, sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent,
    async create(options) {
      const agent = await sdk.Agent.create(options);
      return { ...agent, async send(message, sendOptions) {
        const run = await agent.send(message, sendOptions);
        return { ...run, async *stream() { streaming.resolve(); await ends.promise; yield* run.stream(); },
          async cancel() { cancels++; if (cancels === 1) throw new Error('cancel refused'); await run.cancel(); ends.resolve(); } };
      } };
    } } }) });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const outputs = collect(session.startTurn(turn).outputs);
    await streaming.promise;
    if (session.interruption.kind !== 'supported') throw new Error('interruption required');
    const controller = new AbortController();
    const interrupting = Promise.resolve(session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested', signal: controller.signal }));
    for (let round = 0; round < 10 && cancels === 0; round++) await tick();
    controller.abort();
    assert.deepEqual(await interrupting, { status: 'accepted' });
    assert.deepEqual(await session.close({ reason: 'other' }), { cleanup: 'completed' });
    assert.equal(cancels, 2);
    assert.equal(events(await outputs).findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'canceled');
  } finally { ends.resolve(); assert.deepEqual(await instance.dispose(), { cleanup: 'completed' }); }
});

// Review 52 C: the two public paths the write-ownership test never drove, a `model` selection and a reload
// without a caller signal. Each keeps the operation's own write, so the sent call is `accepted`.
async function onRoute(route: 'driver' | 'registry', options: CursorProviderOptions) {
  if (route === 'registry') { const { instance, registry } = await open(options); return { instance, dispose: () => registry.dispose() }; }
  const instance = await materialize({ credentials: { apiKey: fakeKey }, ...options });
  return { instance, dispose: () => instance.dispose() };
}

for (const route of ['driver', 'registry'] as const) {
  test(`${route} model selection whose caller leaves after Cursor receives Agent.resume is accepted and reports once`, async t => {
    const diagnostics: string[] = [];
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const app = await local(t, async send => send({ type: 'text-delta', text: 'checkpoint' }));
    const sdk = await app.sdk();
    let holding = false;
    const { instance, dispose } = await onRoute(route, { settingSources: [], ...recorder(diagnostics),
      sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async resume(id, options) {
        if (holding) { entered.resolve(); await answer.promise; }
        return sdk.Agent.resume!(id, options);
      } } }) });
    try {
      const session = await instance.adapter.createSession(app.input);
      await collect(session.startTurn(turn).outputs);
      if (session.configuration.kind !== 'selectable') throw new Error('selectable configuration required');
      const catalog = await session.configuration.listConfiguration();
      const field = catalog.fields.find(({ key }) => key === 'model');
      if (field?.fieldKind !== 'single_select') throw new Error('model field required');
      const option = field.options.find(({ optionId }) => optionId !== field.currentValue && optionId !== 'default');
      assert(option, JSON.stringify(field.options));
      holding = true;
      const caller = new AbortController();
      const selecting = Promise.resolve(session.configuration.applyConfigurationSelection({ signal: caller.signal, selection: {
        key: 'model', expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision,
        value: { fieldKind: 'single_select', optionId: option.optionId },
      } }));
      await entered.promise;
      caller.abort();
      assert.deepEqual(await selecting, { status: 'accepted' });
      answer.resolve();
      await dispose();
      await tick();
      assert.deepEqual(late(diagnostics), ['cursor_unawaited_call_completed Agent.resume']);
    } finally { answer.resolve(); await dispose(); }
  });

  test(`${route} reload without a caller signal stays accepted when close joins its sent agent.reload`, async t => {
    const diagnostics: string[] = [];
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const app = await local(t, async send => send({ type: 'text-delta', text: 'checkpoint' }));
    const sdk = await app.sdk();
    const { instance, dispose } = await onRoute(route, { settingSources: [], ...recorder(diagnostics),
      sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async create(options) {
        const agent = await sdk.Agent.create(options);
        return Object.assign(agent, { async reload() { entered.resolve(); await answer.promise; } });
      } } }) });
    try {
      const session = await instance.adapter.createSession(app.input);
      await collect(session.startTurn(turn).outputs);
      if (session.operations.kind !== 'supported') throw new Error('operations required');
      const receipt = Promise.resolve(session.operations.invokeOperation({ invocation: invocation('cursor-reload-settings', 'reload:unsignalled'),
        observationTurnId: parseAgentTurnId('turn:reload-unsignalled') }));
      await entered.promise;
      const closing = Promise.resolve(session.close({ reason: 'other' }));
      answer.resolve();
      await closing;
      await tick();
      assert.deepEqual(await receipt, { invocationId: parseAgentOperationInvocationId('reload:unsignalled'), status: 'accepted' });
      assert.deepEqual(late(diagnostics), []);
    } finally { answer.resolve(); await dispose(); }
  });
}

test('through the raw driver a pre-aborted management operation rejects with the abort and sends nothing', async () => {
  const sdk = createScriptedCursorSdk(compatibility);
  const effects: string[] = [];
  const instance = await materialize({ settingSources: [], credentials: { apiKey: fakeKey },
    sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async archive() { effects.push('Agent.archive'); } } }) });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    if (session.operations.kind !== 'supported') throw new Error('operations required');
    const controller = new AbortController();
    controller.abort();
    let started = false;
    await assert.rejects(Promise.resolve(session.operations.invokeOperation({ invocation: invocation('cursor-archive', 'archive:early'),
      observationTurnId: parseAgentTurnId('turn:archive-early'), signal: controller.signal, onProviderExecutionStarted() { started = true; } })),
    { name: 'AbortError' });
    assert.deepEqual([started, effects], [false, []]);
    assert.deepEqual(await session.close({ reason: 'other' }), { cleanup: 'completed' });
  } finally { assert.deepEqual(await instance.dispose(), { cleanup: 'completed' }); }
});
