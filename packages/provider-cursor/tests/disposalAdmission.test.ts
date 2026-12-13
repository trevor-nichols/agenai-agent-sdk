// ------------------------------------------------------------------------------------------------
//                disposalAdmission.test.ts - Disposal seals only once every admitted close has settled
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentCleanupOutcome, AgentProviderSession } from '@agen-ai/agent-runtime';
import { createCursorProviderDriver } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, fakeKey, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';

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
