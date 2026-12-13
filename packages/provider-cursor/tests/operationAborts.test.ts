// ------------------------------------------------------------------------------------------------
//                operationAborts.test.ts - A caller's abort ends its wait for an interrupt or a compaction
// ------------------------------------------------------------------------------------------------
// Review 43 C. An interrupt Cursor has is accepted at its caller's abort, and the turn's own terminal
// record reports how it ended. A compaction or reload aborted before it reports execution start
// rejects with the abort, as the runtime requires of an operation that never started; one aborted
// after it but before Cursor has the call is canceled; a summarize Cursor has is accepted and its
// late outcome is reported once. Both directly and through the validated registry.

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createCursorProviderDriver, type CursorProviderOptions, type CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, fakeKey, open, sessionInput, turn } from './support.js';
import { holdReads, mcpWorkspace } from './support/mcpFixtures.js';
import { compatibility } from './support/recordings.js';
import { local } from './support/installed.js';

const routes = ['driver', 'validated registry'] as const;
const invocation = (operationId: string, id: string) => ({ invocationId: parseAgentOperationInvocationId(id),
  operationId: parseAgentOperationId(operationId), expectedRevision: 1, values: [] });

test('the raw delete owns admission before notifying the application that it started', async (t) => {
  const app = await local(t, async () => {});
  let deletes = 0;
  const remove = app.platform.deleteAgent.bind(app.platform);
  app.platform.deleteAgent = (...args) => { deletes++; return remove(...args); };
  const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, sdk: app.sdk, settingSources: [] }).materialize(definition);
  try {
    const session = await instance.adapter.createSession(app.input);
    const port = session.operations;
    if (port.kind !== 'supported') throw new Error('Expected delete support');
    const invoke = (id: string, onProviderExecutionStarted?: () => void) => Promise.resolve(port.invokeOperation({
      invocation: invocation('cursor-delete', id), observationTurnId: turn.turnId,
      ...(onProviderExecutionStarted ? { onProviderExecutionStarted } : {}),
    }));
    let reentrant: ReturnType<typeof invoke> | undefined;
    const first = await invoke('delete:first', () => {
      reentrant = invoke('delete:reentrant');
      void reentrant.catch(() => undefined);
    });
    assert(reentrant, 'the start observer invoked a second delete');
    await assert.rejects(reentrant, /session is busy/u);
    assert.deepEqual(first, { invocationId: 'delete:first', status: 'completed' });
    assert.equal(deletes, 1);
  } finally { await instance.dispose(); }
});

async function pending(work: Promise<unknown>) {
  let settled = false;
  void work.then(() => { settled = true; }, () => { settled = true; });
  for (let round = 0; round < 20 && !settled; round++) await tick();
  return settled ? 'settled' : 'pending';
}

/** `work`'s value, or a failure naming `expected` once it has not settled within `ms`. */
async function within<T>(work: Promise<T>, expected: string, ms = 5_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Expected ${expected} within ${ms} ms.`)), ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

// Cursor's run accepts cancel at once, and its stream winds down only once its hold is released:
// `hold` for a turn's run, `summary` for a summarize's. `summarizing` settles when Cursor's
// summarize is entered.
function heldRuns() {
  const sdk = createScriptedCursorSdk(compatibility);
  const hold = Promise.withResolvers<void>();
  const summary = Promise.withResolvers<void>();
  const streaming = Promise.withResolvers<void>();
  const summarizing = Promise.withResolvers<void>();
  const counts = { cancels: 0, summarizes: 0 };
  type Run = Awaited<ReturnType<Awaited<ReturnType<typeof sdk.Agent.create>>['send']>>;
  const held = (run: Run, gate: Promise<void>): Run => ({ ...run, async *stream() { streaming.resolve(); await gate; yield* run.stream(); },
    async cancel() { counts.cancels++; await run.cancel(); } });
  const port: CursorSdkModule = { ...sdk, Agent: { ...sdk.Agent, async create(options) {
    const agent = await sdk.Agent.create(options);
    return { ...agent, send: async (message, sendOptions) => held(await agent.send(message, sendOptions), hold.promise),
      ...(agent.summarize ? { summarize: async () => {
        counts.summarizes++;
        summarizing.resolve();
        return held(await agent.summarize!(), summary.promise);
      } } : {}) };
  } } };
  return { sdk, port, hold, summary, streaming, summarizing, counts };
}

async function opened(route: typeof routes[number], options: CursorProviderOptions) {
  return route === 'driver'
    ? { instance: await createCursorProviderDriver(options).materialize(definition), dispose: undefined as undefined | (() => Promise<void>) }
    : await open(options).then(({ instance, registry }) => ({ instance, dispose: () => registry.dispose() }));
}

const recorder = (diagnostics: string[]): Pick<CursorProviderOptions, 'onDiagnostic'> => ({
  onDiagnostic({ reasonCode, fieldPath }) { diagnostics.push(fieldPath === undefined ? reasonCode : `${reasonCode} ${fieldPath}`); },
});
const late = (diagnostics: readonly string[]) => diagnostics.filter((code) => code.startsWith('cursor_unawaited_'));
// A cleanup's outcome: the driver's `{ cleanup }`, and nothing through the validated registry, whose
// close and dispose are typed void.
const cleaned = (route: typeof routes[number], value: unknown) => assert.deepEqual(value, route === 'driver' ? { cleanup: 'completed' } : undefined);

for (const route of routes) test(`an interrupt's caller abort returns accepted at once, and a pre-aborted one sends nothing (${route})`, async () => {
  const { port, hold, streaming, counts } = heldRuns();
  const { instance, dispose } = await opened(route, { settingSources: [], credentials: { apiKey: fakeKey }, sdk: async () => port });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const outputs = collect(session.startTurn(turn).outputs);
    await streaming.promise;
    if (session.interruption.kind !== 'supported') throw new Error('interruption required');
    // The validated runtime rejects a pre-aborted call before it reaches the provider.
    const early = new AbortController();
    early.abort();
    const before = Promise.resolve(session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested', signal: early.signal }));
    if (route === 'driver') assert.deepEqual(await before, { status: 'canceled' });
    else await assert.rejects(before, { name: 'AbortError' });
    assert.equal(counts.cancels, 0);
    const controller = new AbortController();
    const interrupting = Promise.resolve(session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested', signal: controller.signal }));
    for (let round = 0; round < 5; round++) await tick();
    assert.equal(counts.cancels, 1);
    controller.abort();
    assert.equal(await pending(interrupting), 'settled');
    assert.deepEqual(await interrupting, { status: 'accepted' });
    hold.resolve();
    await outputs;
  } finally { hold.resolve(); cleaned(route, await (dispose ? dispose() : instance.dispose())); }
});

for (const route of routes) test(`a compaction or reload aborted during its credential refresh rejects with the abort, and sends nothing (${route})`, async (t) => {
  for (const operationId of ['cursor-summarize', 'cursor-reload-settings']) await t.test(operationId, async (row) => {
    const { workspace, file } = await mcpWorkspace(row);
    const sdk = createScriptedCursorSdk(compatibility);
    let reloads = 0;
    const port: CursorSdkModule = { ...sdk, Agent: { ...sdk.Agent, async create(options) {
      return { ...await sdk.Agent.create(options), async reload() { reloads++; } };
    } } };
    const diagnostics: string[] = [];
    const { instance, dispose } = await opened(route, { settingSources: ['project'], credentials: { apiKey: fakeKey }, ...recorder(diagnostics),
      sdk: async () => port });
    try {
      const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
      await collect(session.startTurn(turn).outputs);
      if (session.operations.kind !== 'supported') throw new Error('operations required');
      const gate = holdReads(row, file);
      const controller = new AbortController();
      let started = false;
      const invoking = Promise.resolve(session.operations.invokeOperation({ invocation: invocation(operationId, `refresh:${operationId}:${route}`),
        observationTurnId: parseAgentTurnId(`turn:refresh:${operationId}:${route.replace(' ', '-')}`), signal: controller.signal,
        onProviderExecutionStarted() { started = true; }, onOutput() {} }));
      await gate.scans[0]!.entered.promise;
      controller.abort();
      await assert.rejects(invoking, { name: 'AbortError' });
      gate.release();
      cleaned(route, await session.close({ reason: 'other' }));
      assert.deepEqual({ started, sent: sdk.calls.effects.filter((effect) => effect === 'summarize').length + reloads, late: late(diagnostics) },
        { started: false, sent: 0, late: [] });
    } finally { cleaned(route, await (dispose ? dispose() : instance.dispose())); }
  });
});

for (const route of routes) test(`a compaction aborted in its start callback is canceled, and one Cursor has is accepted and reported late (${route})`, { timeout: 10_000 }, async () => {
  const { port, hold, counts } = heldRuns();
  const diagnostics: string[] = [];
  const { instance, dispose } = await opened(route, { settingSources: [], credentials: { apiKey: fakeKey }, ...recorder(diagnostics), sdk: async () => port });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    hold.resolve();
    await collect(session.startTurn(turn).outputs);
    if (session.operations.kind !== 'supported') throw new Error('operations required');
    const atStart = new AbortController();
    const unsent: string[] = [];
    assert.deepEqual(await session.operations.invokeOperation({ invocation: invocation('cursor-summarize', `start:${route}`),
      observationTurnId: parseAgentTurnId(`turn:start:${route.replace(' ', '-')}`), signal: atStart.signal,
      onProviderExecutionStarted() { atStart.abort(); }, onOutput(output) {
        unsent.push(output.kind !== 'event' ? output.kind : output.event.type === 'usage.observed'
          ? `usage.observed ${output.event.payload.measurement.kind}` : output.event.type);
      } }), { invocationId: parseAgentOperationInvocationId(`start:${route}`), status: 'canceled' });
    assert.deepEqual([counts.summarizes, late(diagnostics)], [0, []]);
    const held = heldRuns();
    const dispatched = await opened(route, { settingSources: [], credentials: { apiKey: fakeKey }, ...recorder(diagnostics), sdk: async () => held.port });
    try {
      const other = await dispatched.instance.adapter.createSession(sessionInput);
      held.hold.resolve();
      await collect(other.startTurn(turn).outputs);
      if (other.operations.kind !== 'supported') throw new Error('operations required');
      const caller = new AbortController();
      const invoking = Promise.resolve(other.operations.invokeOperation({ invocation: invocation('cursor-summarize', `sent:${route}`),
        observationTurnId: parseAgentTurnId(`turn:sent:${route.replace(' ', '-')}`), signal: caller.signal,
        onProviderExecutionStarted() {}, onOutput() {} }));
      await within(held.summarizing.promise, "the invocation to enter Cursor's summarize");
      assert.equal(held.counts.summarizes, 1);
      caller.abort();
      assert.deepEqual(await invoking, { invocationId: parseAgentOperationInvocationId(`sent:${route}`), status: 'accepted' });
      assert.deepEqual(late(diagnostics), []);
      held.summary.resolve();
      cleaned(route, await other.close({ reason: 'other' }));
      assert.equal(late(diagnostics).length, 1);
      assert.match(late(diagnostics)[0]!, /^cursor_unawaited_call_(completed|canceled|failed) agent\.summarize$/u);
      // The compaction that never reached Cursor still ends its usage: both routes deliver the provider's own
      // observation after the operation settled.
      assert.deepEqual(unsent, ['usage.observed unavailable']);
    } finally { cleaned(route, await (dispatched.dispose ? dispatched.dispose() : dispatched.instance.dispose())); }
  } finally { hold.resolve(); cleaned(route, await (dispose ? dispose() : instance.dispose())); }
});
