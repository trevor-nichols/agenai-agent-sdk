// ------------------------------------------------------------------------------------------------
//                mcpPublicationHold.test.ts - Nonblocking publication during marketplace discovery
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settleHandles, setTimeout as delay } from 'node:timers/promises';
import type { AgentOptions } from '@cursor/sdk';
import { createCursorProviderDriver } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, events, fakeKey, sessionInput, turn } from './support.js';
import { local } from './support/installed.js';
import { compatibility } from './support/recordings.js';
import { holdReads, watchDiscoveryTimers, marketplaceFixture } from './support/mcpFixtures.js';

test('marketplace publication never fills the installed SDK ingress', { timeout: 5_000 }, async (t) => {
  const { files, install } = await marketplaceFixture(t);
  const gate = holdReads(t, files('capacity'));
  const scan = gate.scans[0]!;
  const deltas = ['First ', 'second ', 'third ', 'last.'];
  const nativeProgress = Promise.withResolvers<void>();
  const installed = await local(t, async (send) => {
    await install('capacity', 'test-value-0000-marketplace-capacity');
    for (const text of deltas) await send({ type: 'thinking-delta', text });
    nativeProgress.resolve();
  }, undefined, { limits: { maximumQueuedItems: 2 } });
  const session = await installed.instance.adapter.createSession({ ...installed.input, onBindingCreated() {} });
  const seen: string[] = [];
  const started = session.startTurn(turn);
  const collected = (async () => {
    for await (const output of started.outputs) {
      if (output.kind === 'event' && output.event.type === 'content.delta') seen.push(output.event.payload.delta);
    }
  })();
  try {
    await scan.entered.promise;
    assert.equal(await Promise.race([nativeProgress.promise.then(() => 'finished'), delay(200, 'blocked')]), 'finished');
    assert.deepEqual(seen, []);
  } finally {
    gate.release();
    await collected;
  }
  assert.equal(seen.join(''), deltas.join(''));
});

test('cancellation before the first model observation starts no post-executor read', { timeout: 5_000 }, async (t) => {
  const { files, install, workspace } = await marketplaceFixture(t);
  const gate = holdReads(t, files('unobserved'));
  const timer = watchDiscoveryTimers(t);
  const installed = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
  const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, settingSources: ['plugins'],
    sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async create(options: AgentOptions) {
      const agent = await sdk.Agent.create(options);
      return { ...agent, async send() {
        await install('unobserved', 'test-value-0000-marketplace-unobserved');
        installed.resolve();
        return {
          async *stream() { await canceled.promise; },
          async wait() { await canceled.promise; return { id: compatibility.result.id, status: 'cancelled' as const }; },
          async cancel() { canceled.resolve(); },
        };
      } };
    } } }),
  }).materialize(definition);
  const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace, onBindingCreated() {} });
  const controller = new AbortController();
  const execution = timer.run(() => session.startTurn({ ...turn, signal: controller.signal }));
  const output = collect(execution.outputs);
  const departed = assert.rejects(output, { name: 'AbortError' });
  try {
    await installed.promise;
    controller.abort();
    const outcome = await Promise.race([departed.then(() => 'settled'), delay(200, 'pending')]);
    assert.equal(outcome, 'settled');
    assert.equal(gate.reads, 0);
    await settleHandles();
    await settleHandles();
    assert.equal(timer.timers.size, 0);
    assert.deepEqual(await session.close({ reason: 'other' }), { cleanup: 'completed' });
  } finally {
    gate.release();
    await instance.dispose();
    await output.catch(() => undefined);
  }
});

for (const exit of ['interrupt', 'abort', 'close', 'dispose', 'deadline'] as const) test(`marketplace publication keeps native control available through a held read (${exit})`, { timeout: 5_000 }, async (t) => {
  const { workspace, files, install } = await marketplaceFixture(t);
  const token = 'test-value-0000-window-held';
  const configured = holdReads(t, files('held'));
  const first = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  const gate = configured.scans[0]!;
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
  const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey },
    settingSources: ['plugins'], limits: { maximumQueuedItems: 2 }, sdk: async () => ({
    ...sdk, Agent: { ...sdk.Agent, async create(options: AgentOptions) {
      const agent = await sdk.Agent.create(options);
      return { ...agent, async send(_message, callbacks) {
        await install('held', token);
        await callbacks?.onDelta?.({ update: { type: 'text-delta',
          text: 'First model output ' + fakeKey } });
        first.resolve();
        return {
          async *stream() {},
          async wait() {
            if (exit !== 'deadline') await canceled.promise;
            return { id: compatibility.result.id, status: exit === 'deadline' ? 'finished' as const : 'cancelled' as const };
          },
          async cancel() { canceled.resolve(); },
          async steer(text: string) {
            await callbacks?.onDelta?.({ update: { type: 'turn-ended' } });
            await callbacks?.onDelta?.({ update: { type: 'user-message-appended',
              userMessage: { type: 'user_message', session_id: compatibility.agentId, text } } });
            return 'complete_delivered' as const;
          },
        };
      } };
    } },
  }) }).materialize(definition);
  const timers = watchDiscoveryTimers(t);
  const signal = new AbortController();
  try {
    const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace, onBindingCreated() {} });
    const execution = timers.run(() => session.startTurn({ ...turn, signal: signal.signal }));
    const published: ReturnType<typeof events> = [];
    const output = (async () => {
      for await (const row of execution.outputs) if (row.kind === 'event') published.push(row.event);
    })();
    const departed = exit === 'abort' ? assert.rejects(output, { name: 'AbortError' }) : undefined;
    await gate.entered.promise;
    assert.equal(await Promise.race([first.promise.then(() => 'returned'), delay(150, 'pending')]), 'returned');
    assert.deepEqual(published.map(({ type }) => type), ['turn.started']);
    let stopping: Promise<unknown> | undefined;
    if (exit === 'interrupt') {
      assert(session.steering.kind === 'supported' && session.interruption.kind === 'supported');
      const steering = Promise.resolve(session.steering.steerTurn({ turnId: turn.turnId,
        parts: [{ type: 'text', text: 'Continue.' }] }));
      assert.equal(await Promise.race([steering.then(({ status }) => status), delay(150, 'pending')]), 'delivered');
      stopping = Promise.resolve(session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' }))
        .then((receipt) => assert.equal(receipt.status, 'canceled'));
    }
    if (exit === 'abort') signal.abort();
    if (exit === 'close') stopping = Promise.resolve(session.close({ reason: 'shutdown' }));
    if (exit === 'dispose') stopping = Promise.resolve(instance.dispose());
    if (exit !== 'deadline') {
      assert.equal(await Promise.race([canceled.promise.then(() => 'canceled'), delay(150, 'pending')]), 'canceled');
      assert.equal(gate.signal?.aborted, true);
      await settleHandles();
      await settleHandles();
      assert.equal(gate.exited, true, 'teardown released the held file read');
      assert.equal(timers.timers.size, 0, 'teardown destroyed the discovery deadline');
    }
    await stopping;
    if (departed) {
      assert.equal(await Promise.race([departed.then(() => 'departed'), delay(150, 'pending')]), 'departed');
      assert.deepEqual(published.map(({ type }) => type), ['turn.started']);
      assert.deepEqual(await session.close({ reason: 'other' }), { cleanup: 'completed' });
      return;
    }
    await output;
    const arriving = published.map(({ type }) => type);
    assert(arriving.includes('content.delta'));
    assert.equal(gate.signal?.aborted, true);
    assert(arriving.includes('runtime.warning'));
    assert(arriving.indexOf('runtime.warning') < arriving.indexOf('content.delta'));
    assert(arriving.indexOf('content.delta') < arriving.indexOf('turn.completed'));
    assert.equal(published.filter((row) => row.type === 'content.delta').map((row) => row.payload.delta).join(''),
      'First model output [REDACTED]');
    assert.equal(published.findLast((row) => row.type === 'turn.completed')?.payload.outcome,
      exit === 'deadline' ? 'completed' : 'canceled');
  } finally {
    configured.release();
    await instance.dispose();
  }
});
