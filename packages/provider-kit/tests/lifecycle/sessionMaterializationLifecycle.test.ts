// ------------------------------------------------------------------------------------------------
//                sessionMaterializationLifecycle.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createSessionMaterializationLifecycle,
  type SessionMaterializeInput,
} from '../../src/index.js';

interface MaterializedSession {
  readonly providerConversationId: string;
  readonly generation: number;
}

function createHarness(
  materialize: (
    input: SessionMaterializeInput,
  ) => Promise<MaterializedSession>,
  disposeMaterialized: (session: MaterializedSession) => Promise<void>,
) {
  const published: number[] = [];
  let stopped = 0;
  const lifecycle = createSessionMaterializationLifecycle({
    materialize,
    providerConversationIdOf: (session) => session.providerConversationId,
    disposeMaterialized,
    assertReusable: () => undefined,
    onPublished: (session) => published.push(session.generation),
    onStopped: () => {
      stopped += 1;
    },
  });
  return {
    lifecycle,
    published,
    stopped: () => stopped,
  };
}

test('one-session lifecycle coalesces matching starts and resumes only its committed binding', async () => {
  const gate = Promise.withResolvers<void>();
  const inputs: SessionMaterializeInput[] = [];
  const disposed: number[] = [];
  let generation = 0;
  const harness = createHarness(
    async (input) => {
      inputs.push(input);
      generation += 1;
      if (generation === 1) await gate.promise;
      return {
        providerConversationId:
          input.providerConversationId ?? 'conversation-101',
        generation,
      };
    },
    async (session) => {
      disposed.push(session.generation);
    },
  );

  const first = harness.lifecycle.ensureStarted(null);
  const second = harness.lifecycle.ensureStarted(null);
  await assert.rejects(
    harness.lifecycle.ensureStarted('conversation-conflict'),
    { kind: 'start_conflict' },
  );
  gate.resolve();
  const [left, right] = await Promise.all([first, second]);
  assert.equal(left, right);
  assert.deepEqual(harness.published, [1]);

  await harness.lifecycle.stop();
  const restarted = await harness.lifecycle.ensureStarted('conversation-101');
  assert.equal(restarted.generation, 2);
  assert.equal(inputs[1]?.providerConversationId, 'conversation-101');
  assert.deepEqual(disposed, [1]);
  assert.equal(harness.stopped(), 1);
  await harness.lifecycle.dispose();
  assert.deepEqual(disposed, [1, 2]);
  assert.equal(harness.stopped(), 2);
});

test('permanent disposal aborts and cleans an unpublished start before rejecting reuse', async () => {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const disposed: number[] = [];
  const harness = createHarness(
    async (input) => {
      entered.resolve();
      await gate.promise;
      assert.equal(input.signal.aborted, true);
      return { providerConversationId: 'conversation-201', generation: 1 };
    },
    async (session) => {
      disposed.push(session.generation);
    },
  );

  const starting = harness.lifecycle.ensureStarted(null);
  await entered.promise;
  const disposal = harness.lifecycle.dispose();
  assert.equal(harness.lifecycle.inspect().state, 'stopping');
  gate.resolve();
  await assert.rejects(starting, { kind: 'start_canceled' });
  await disposal;
  assert.deepEqual(disposed, [1]);
  assert.deepEqual(harness.lifecycle.inspect(), {
    state: 'disposed',
    providerConversationId: null,
  });
  await assert.rejects(harness.lifecycle.ensureStarted(null), {
    kind: 'disposed',
  });
});

test('mismatched native identity is cleaned without replacing committed authority', async () => {
  const disposed: number[] = [];
  const harness = createHarness(
    async () => ({
      providerConversationId: 'conversation-unexpected',
      generation: 1,
    }),
    async (session) => {
      disposed.push(session.generation);
    },
  );

  await assert.rejects(
    harness.lifecycle.ensureStarted('conversation-expected'),
    { kind: 'provider_conversation_mismatch' },
  );
  assert.deepEqual(disposed, [1]);
  assert.deepEqual(harness.lifecycle.inspect(), {
    state: 'stopped',
    providerConversationId: 'conversation-expected',
  });
  await harness.lifecycle.dispose();
});

test('failed cleanup keeps exact materialization ownership for a joined retry', async () => {
  let cleanupAttempts = 0;
  const harness = createHarness(
    async () => ({
      providerConversationId: 'conversation-301',
      generation: 1,
    }),
    async () => {
      cleanupAttempts += 1;
      if (cleanupAttempts === 1) throw new Error('cleanup retry required');
    },
  );

  const materialized = await harness.lifecycle.ensureStarted(null);
  await assert.rejects(harness.lifecycle.stop(), /cleanup retry required/u);
  assert.equal(harness.lifecycle.current(), materialized);
  assert.equal(harness.lifecycle.inspect().state, 'stopping');

  const firstRetry = harness.lifecycle.stop();
  const joinedRetry = harness.lifecycle.stop();
  await Promise.all([firstRetry, joinedRetry]);
  assert.equal(cleanupAttempts, 2);
  assert.equal(harness.lifecycle.current(), null);
  await harness.lifecycle.dispose();
});

test('stale native failure fencing cannot stop a replacement materialization', async () => {
  let generation = 0;
  const harness = createHarness(
    async (input) => ({
      providerConversationId:
        input.providerConversationId ?? 'conversation-401',
      generation: ++generation,
    }),
    async () => undefined,
  );

  const stale = await harness.lifecycle.ensureStarted(null);
  await harness.lifecycle.stop();
  const current = await harness.lifecycle.ensureStarted('conversation-401');
  assert.equal(current.generation, 2);
  assert.equal(await harness.lifecycle.stopIfCurrent(stale), false);
  assert.equal(harness.lifecycle.current(), current);
  assert.equal(await harness.lifecycle.stopIfCurrent(current), true);
  await harness.lifecycle.dispose();
});
