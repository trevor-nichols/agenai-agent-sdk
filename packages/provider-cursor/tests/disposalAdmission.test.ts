// ------------------------------------------------------------------------------------------------
//                disposalAdmission.test.ts - Disposal seals only once every admitted close has settled
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentHostCleanupError, createAgentHost } from '@agen-ai/agent-host';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { isAgentProviderSessionCleanupErrorFor, type AgentCleanupOutcome, type AgentProviderSession } from '@agen-ai/agent-runtime';
import { createCursorProviderDriver } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, fakeKey, sessionInput, turn } from './support.js';
import { controlPeer } from './support/controlPeer.js';
import { compatibility } from './support/recordings.js';

for (const direct of [false, true]) {
  test(`a failed controlled opening retains the caller's cleanup retry (${direct ? 'driver' : 'runtime registry'})`, async t => {
    const app = await controlPeer(t, { direct });
    const { input, launch } = await app.approve(undefined, ['model']);
    app.hooks.model = () => undefined; // Fail the required readback after Local creates its first run.
    app.hooks.reservations = 'paged'; // An incomplete listing cannot authorize cancellation.
    try {
      const failure: unknown = await Promise.resolve(app.adapter.createSession(input)).catch((error: unknown) => error);
      assert.ok(isAgentProviderSessionCleanupErrorFor(failure, input));
      assert.equal(isAgentProviderSessionCleanupErrorFor(failure, { ...input }), false);
      assert.equal(launch.receipt().send, 'refused');
      assert.equal(launch.receipt().cleanup, 'owed');
      assert.equal(app.reservationReads.length, 1);
      const [reservation] = (await app.store.runs.list()).items;
      assert.ok(reservation);
      assert.equal(reservation.status, 'queued');
      await assert.rejects(async () => app.adapter.createSession(input));
      delete app.hooks.reservations;
      const retry = failure.retryCleanup();
      assert.equal(failure.retryCleanup(), retry);
      await retry;
      assert.equal((await app.store.runs.get(reservation))?.status, 'cancelled');
      await failure.retryCleanup();
      await assert.rejects(async () => app.adapter.createSession(input));
      assert.equal(await app.owner.dispose(), undefined);
      assert.equal(launch.receipt().cleanup, 'confirmed');
      assert.equal(app.reservationReads.length, 2);
      assert.equal(app.creates.length, 1);
      assert.equal(app.lifecycle.dispose, 1);
      assert.equal(app.sends.length, 0);
    } finally {
      delete app.hooks.reservations;
      await app.owner.dispose();
    }
  });
}

test('Agent Host fences the failed Cursor opening until its original reservation is released', async t => {
  const app = await controlPeer(t, { direct: true });
  // Give Host the real controlled instance that owns this fixture's discovery and approval.
  const instance = app.owner;
  assert.ok('adapter' in instance);
  const driver = { ...app.provider.driver, materialize: () => instance };
  const host = await createAgentHost({ drivers: [driver], instances: [definition] });
  try {
    const { input, launch } = await app.approve(undefined, ['model']);
    app.hooks.model = () => undefined;
    app.hooks.reservations = 'paged';
    const open = () => host.openSession({ instanceId: definition.instanceId, sessionId: input.sessionId,
      cwd: input.workingDirectory, configuration: launch.configuration });
    const failure: unknown = await open().catch((error: unknown) => error);
    assert.ok(failure instanceof AgentHostCleanupError);
    assert.equal(launch.receipt().cleanup, 'owed');
    await assert.rejects(open(), { code: 'agent_host_session_unsettled' });
    assert.equal(app.reservationReads.length, 1);
    delete app.hooks.reservations;
    await failure.retryCleanup();
    await app.assertReleased();
    await failure.retryCleanup();
    await assert.rejects(open(), { code: 'agent_host_provider_failed' });
    await host.dispose();
    assert.equal(launch.receipt().cleanup, 'confirmed');
    assert.equal(app.reservationReads.length, 2);
    assert.equal(app.creates.length, 1);
    assert.equal(app.sends.length, 0);
    assert.equal(app.lifecycle.dispose, 1);
  } finally {
    delete app.hooks.reservations;
    await host.dispose();
  }
});

const selection = {
  selection: { key: 'auto-review', expectedCatalogRevision: 1, expectedFieldRevision: 1,
    value: { fieldKind: 'single_select', optionId: 'enabled' } },
} as const;
// Whether work has settled once every turn the test does not hold has run; no wall clock decides.
async function pending(work: Promise<unknown>) {
  let settled = false;
  void work.then(() => { settled = true; }, () => { settled = true; });
  for (let round = 0; round < 20 && !settled; round++) await new Promise((resolve) => setImmediate(resolve));
  return settled ? 'settled' : 'pending';
}

for (const reject of [false, true]) {
  test(`disposal joins the failed opening's reservation cancellation (${reject ? 'rejected' : 'released'})`, async t => {
    const app = await controlPeer(t, { direct: true });
    const { input, launch } = await app.approve(undefined, ['model']);
    app.hooks.model = () => undefined;
    app.hooks.reservations = 'paged';
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    let cancellations = 0;
    try {
      const failure: unknown = await Promise.resolve(app.adapter.createSession(input)).catch((error: unknown) => error);
      assert.ok(isAgentProviderSessionCleanupErrorFor(failure, input));
      delete app.hooks.reservations;
      app.hooks.beforeReservationCancel = async () => {
        cancellations++;
        started.resolve();
        await resume.promise;
        if (reject) throw new Error('reservation cancellation failed');
      };
      const retry = failure.retryCleanup();
      await started.promise;
      const disposal = Promise.resolve(app.owner.dispose());
      assert.equal(await pending(disposal), 'pending');
      resume.resolve();
      if (reject) {
        await assert.rejects(retry);
        assert.partialDeepStrictEqual(await disposal, { kind: 'cleanup_owed' });
        assert.equal(launch.receipt().cleanup, 'owed');
      } else {
        await retry;
        assert.equal(await disposal, undefined);
      }
      assert.equal(cancellations, 1);
      assert.equal(app.reservationReads.length, 2); // Initial ambiguous page, then one shared read.
      delete app.hooks.beforeReservationCancel;
      await failure.retryCleanup();
      assert.equal(await app.owner.dispose(), undefined);
      assert.equal(app.reservationReads.length, reject ? 3 : 2);
      assert.equal(launch.receipt().cleanup, 'confirmed');
      assert.equal(app.lifecycle.dispose, 1);
      await app.assertReleased();
    } finally {
      resume.resolve();
      delete app.hooks.beforeReservationCancel;
      delete app.hooks.reservations;
      await app.owner.dispose();
    }
  });
}

// A configuration change entered before disposal holds Cursor's resume; the session's original
// handle fails to close once or twice.
async function reconfiguring(failures: number, candidateId?: string) {
  const sdk = createScriptedCursorSdk(compatibility);
  const resuming = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  const attempts = { original: 0, candidate: 0 };
  const driver = createCursorProviderDriver({ settingSources: [], credentials: { apiKey: fakeKey }, sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent,
    async create(options) {
      const original = await sdk.Agent.create(options);
      return { ...original, async [Symbol.asyncDispose]() {
        if (++attempts.original <= failures) throw new Error('original close failed');
        await original[Symbol.asyncDispose]();
      } };
    },
    async resume(id, options) {
      resuming.resolve();
      await resumed.promise;
      const candidate = await sdk.Agent.resume!(candidateId ?? id, options);
      return { ...candidate, async [Symbol.asyncDispose]() {
        if (++attempts.candidate === 1 && candidateId) throw new Error('candidate close failed');
        await candidate[Symbol.asyncDispose]();
      } };
    },
  } }) });
  const instance = await driver.materialize(definition);
  const session = await instance.adapter.createSession(sessionInput);
  await collect(session.startTurn(turn).outputs);
  if (session.configuration.kind !== 'selectable') throw new Error('selectable configuration required');
  const changing = Promise.resolve(session.configuration.applyConfigurationSelection(selection));
  await resuming.promise;
  return { sdk, instance, changing, attempts, resume: () => resumed.resolve() };
}

// Close publishes its attempt before its abort listeners run, so a close one of them asks for
// (here Cursor's cancel of a running compaction) joins it instead of starting another. Cursor's
// close fails once: one attempt leaves both calls owed after a single close, where a second
// attempt would retry it and complete.
test('a close asked for while close aborts its work joins the published attempt', async () => {
  const sdk = createScriptedCursorSdk(compatibility);
  const streaming = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let session: AgentProviderSession;
  let joined: Promise<AgentCleanupOutcome | void> | undefined;
  let closes = 0;
  const driver = createCursorProviderDriver({ settingSources: [], credentials: { apiKey: fakeKey }, sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent,
    async create(options) {
      const agent = await sdk.Agent.create(options);
      return { ...agent, async [Symbol.asyncDispose]() {
        if (++closes === 1) throw new Error('scripted close failure');
        await agent[Symbol.asyncDispose]();
      }, async summarize() {
        const run = await agent.summarize!();
        return { ...run,
          async *stream() { streaming.resolve(); await release.promise; yield* run.stream(); },
          async cancel() { joined = Promise.resolve(session.close({ reason: 'other' })); release.resolve(); return run.cancel(); } };
      } };
    },
  } }) });
  const instance = await driver.materialize(definition);
  try {
    session = await instance.adapter.createSession(sessionInput);
    if (session.operations.kind !== 'supported') throw new Error('operations required');
    const compaction = Promise.resolve(session.operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('compaction:closing'), operationId: parseAgentOperationId('cursor-summarize'),
        expectedRevision: 1, values: [] }, observationTurnId: parseAgentTurnId('turn:closing'),
    }));
    await streaming.promise;
    const closing = Promise.resolve(session.close({ reason: 'other' }));
    assert(joined);
    assert.deepEqual([await joined, await closing], [{ cleanup: 'owed' }, { cleanup: 'owed' }]);
    assert.equal(closes, 1);
    // Close ended the compaction's wait; Cursor's canceled run is reported once it settles.
    assert.equal((await compaction).status, 'accepted');
    assert.deepEqual(await session.close({ reason: 'other' }), { cleanup: 'completed' });
    assert.deepEqual(sdk.calls.close, [compatibility.agentId]);
  } finally { release.resolve(); assert.deepEqual(await instance.dispose(), { cleanup: 'completed' }); }
});

for (const failures of [1, 2]) {
  test(`disposal waits for a same-conversation reconfiguration after ${failures} original close failure(s)`, async () => {
    const { instance, changing, attempts, resume } = await reconfiguring(failures);
    const disposing = Promise.resolve(instance.dispose());
    void disposing.catch(() => undefined);
    assert.equal(await pending(disposing), 'pending');
    resume();
    assert.equal((await changing).status, 'accepted');
    assert.deepEqual(await disposing, { cleanup: 'owed' });
    if (failures === 2) assert.deepEqual(await instance.dispose(), { cleanup: 'owed' });
    assert.deepEqual(await instance.dispose(), { cleanup: 'completed' });
    assert.deepEqual(attempts, { original: failures + 1, candidate: 1 });
  });

  test(`disposal owns a mismatched candidate's failed cleanup before reporting, after ${failures} original close failure(s)`, async () => {
    const { sdk, instance, changing, attempts, resume } = await reconfiguring(failures, 'mismatched-candidate');
    const disposing = Promise.resolve(instance.dispose());
    void disposing.catch(() => undefined);
    assert.equal(await pending(disposing), 'pending');
    resume();
    // Disposal ended the change's wait before Cursor returned the other conversation.
    assert.equal((await changing).status, 'accepted');
    assert.deepEqual(await disposing, { cleanup: 'owed' });
    // The candidate's failed cleanup joined that disposal, which retried it once.
    assert.equal(attempts.candidate, 2);
    if (failures === 2) assert.deepEqual(await instance.dispose(), { cleanup: 'owed' });
    assert.deepEqual(await instance.dispose(), { cleanup: 'completed' });
    assert.deepEqual(attempts, { original: failures + 1, candidate: 2 });
    assert.deepEqual(sdk.calls.close.sort(), [compatibility.agentId, 'mismatched-candidate'].sort());
  });
}
