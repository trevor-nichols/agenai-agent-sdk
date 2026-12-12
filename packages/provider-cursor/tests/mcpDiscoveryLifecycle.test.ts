// ------------------------------------------------------------------------------------------------
//                mcpDiscoveryLifecycle.test.ts - Cancellation and ownership during MCP credential discovery
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settleHandles, setTimeout as delay } from 'node:timers/promises';
import { parseAgentApprovalOptionId, parseAgentRequestId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentOptions, SDKUserMessage, SendOptions } from '@cursor/sdk';
import { createCursorProviderDriver } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, events, fakeKey, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';
import { mcpWorkspace, holdReads, watchDiscoveryTimers } from './support/mcpFixtures.js';

test('aborted steering during discovery settles before send and never reaches the SDK', { timeout: 5_000 }, async (t) => {
  const { workspace, file } = await mcpWorkspace(t);
  const finished = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
  let nativeSteers = 0;
  const { registry, instance } = await open({ settingSources: ['project'], sdk: async () => ({
    ...sdk, Agent: { ...sdk.Agent, async create(options: AgentOptions) {
      const agent = await sdk.Agent.create(options);
      return { ...agent, async send(_message: string | SDKUserMessage, options?: SendOptions) {
        started.resolve();
        return {
          async *stream() { await finished.promise; },
          async wait() { await finished.promise; return compatibility.result; },
          async cancel() { finished.resolve(); },
          async steer(text: string) {
            nativeSteers++;
            await options?.onDelta?.({ update: { type: 'turn-ended' } });
            await options?.onDelta?.({ update: { type: 'user-message-appended',
              userMessage: { type: 'user_message', session_id: 'fixture-session', text } } });
            return 'complete_delivered' as const;
          },
        };
      } };
    } },
  }) });
  const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
  const gate = holdReads(t, file);
  const output = collect(session.startTurn(turn).outputs);
  try {
    await gate.scans[0]!.entered.promise;
    assert(session.steering.kind === 'supported');
    const signal = new AbortController();
    const receipt = Promise.resolve(session.steering.steerTurn({ turnId: turn.turnId, signal: signal.signal,
      parts: [{ type: 'text', text: 'Never dispatch this.' }] }));
    signal.abort();
    const immediate = await Promise.race([receipt.then(({ status }) => status), delay(150, 'pending')]);
    gate.release();
    await started.promise;
    assert.equal(immediate, 'rejected');
    assert.equal((await receipt).status, 'rejected');
    assert.equal(nativeSteers, 0);
  } finally {
    gate.release();
    finished.resolve();
    await output.catch(() => undefined);
    await registry.dispose();
  }
});

for (const teardown of ['interrupt', 'abort', 'close', 'dispose'] as const) {
  test(`${teardown} cancels the discovery read and deadline for an unstarted turn`, { timeout: 5_000 }, async (t) => {
    const { workspace, file } = await mcpWorkspace(t);
    const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
    const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey },
      settingSources: ['project'], sdk: async () => sdk }).materialize(definition);
    const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
    const gate = holdReads(t, file);
    const scan = gate.scans[0]!;
    const handles = watchDiscoveryTimers(t);
    const signal = new AbortController();
    const execution = handles.run(() => session.startTurn({ ...turn, signal: signal.signal }));
    const output = collect(execution.outputs);
    const departed = teardown === 'abort' ? assert.rejects(output, { name: 'AbortError' }) : undefined;
    try {
      await scan.entered.promise;
      assert(handles.timers.size > 0, 'a pending discovery has a deadline handle');
      const answer = await execution.resolveRequest({ resolution: { requestKind: 'approval',
        requestId: parseAgentRequestId('discovery-request'), disposition: 'selected', optionId: parseAgentApprovalOptionId('allow-once') } });
      assert.equal(answer.status, 'rejected');
      assert.equal(sdk.calls.send.length, 0);
      if (teardown === 'interrupt') {
        assert(session.interruption.kind === 'supported');
        const receipt = await session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' });
        assert.equal(receipt.status, 'canceled');
      }
      if (teardown === 'abort') signal.abort();
      if (teardown === 'close') await session.close({ reason: 'shutdown' });
      if (teardown === 'dispose') await instance.dispose();
      if (departed) await departed;
      else assert.equal(events(await output).findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'canceled');
      await settleHandles();
      await settleHandles();
      assert.equal(scan.signal?.aborted, true, 'teardown aborts the owned file read');
      assert.equal(scan.exited, true, 'the held file read was released by abort');
      assert.deepEqual([...handles.timers], [], 'the discovery deadline handle was destroyed');
      assert.equal(sdk.calls.send.length, 0);
    } finally {
      gate.release();
      await output.catch(() => undefined);
      if (teardown !== 'dispose') await instance.dispose();
    }
  });
}

for (const action of ['create', 'resume'] as const) {
  test(`disposal cancels an active run before waiting for a discovery-blocked ${action}`, { timeout: 5_000 }, async (t) => {
    const current = await mcpWorkspace(t);
    const waiting = await mcpWorkspace(t);
    const finished = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const canceled = Promise.withResolvers<void>();
    const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
    const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, settingSources: ['project'],
      sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async create(options: AgentOptions) {
        const agent = await sdk.Agent.create(options);
        return { ...agent, async send() {
          started.resolve();
          return {
            async *stream() { await finished.promise; },
            async wait() { await finished.promise; return { ...compatibility.result, status: 'cancelled' as const }; },
            async cancel() { canceled.resolve(); finished.resolve(); },
          };
        } };
      } } }),
    }).materialize(definition);
    const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: current.workspace });
    const activeOutput = collect(session.startTurn(turn).outputs);
    const gate = holdReads(t, waiting.file);
    const scan = gate.scans[0]!;
    const handles = watchDiscoveryTimers(t);
    let disposal: ReturnType<typeof instance.dispose> | undefined;
    let opening: Promise<unknown> | undefined;
    try {
      await started.promise;
      const resumption = instance.adapter.resumption;
      assert(resumption.kind === 'supported');
      const input = { ...sessionInput, sessionId: parseAgentSessionId('waiting:discovery'), workingDirectory: waiting.workspace,
        configuration: { ...sessionInput.configuration, selections: [{
          key: 'model', fieldRevision: 1, value: { fieldKind: 'single_select' as const, optionId: 'composer-1.5' },
        }] },
      };
      opening = handles.run(() => Promise.resolve(action === 'create' ? instance.adapter.createSession(input)
        : resumption.resumeSession({ ...input, binding: session.binding })));
      const settled = opening.then(() => 'opened', () => 'rejected');
      await scan.entered.promise;
      disposal = instance.dispose();
      const cancellation = await Promise.race([canceled.promise.then(() => 'canceled'), delay(150, 'pending')]);
      const openingResult = await Promise.race([settled, delay(150, 'pending')]);
      gate.release();
      await disposal;
      assert.equal(cancellation, 'canceled');
      assert.equal(openingResult, 'rejected');
      assert.equal(sdk.calls.create.length, 1);
      assert.equal(sdk.calls.resume.length, 0);
      assert.equal(scan.signal?.aborted, true);
      assert.equal(scan.exited, true);
      await settleHandles();
      await settleHandles();
      assert.deepEqual([...handles.timers], []);
      assert.equal(events(await activeOutput).findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'canceled');
    } finally {
      gate.release();
      finished.resolve();
      await Promise.allSettled([opening, activeOutput, disposal ?? instance.dispose()]);
    }
  });

}

test('disposal cancels an active run while an entered native opening finishes', { timeout: 5_000 }, async () => {
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
  const started = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  let openings = 0;
  const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, settingSources: [],
    sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async create(options) {
      if (++openings === 2) {
        entered.resolve();
        await release.promise;
        return sdk.Agent.create(options);
      }
      const agent = await sdk.Agent.create(options);
      return { ...agent, async send() {
        started.resolve();
        return {
          async *stream() { await finished.promise; },
          async wait() { await finished.promise; return { ...compatibility.result, status: 'cancelled' as const }; },
          async cancel() { canceled.resolve(); finished.resolve(); },
        };
      } };
    } } }),
  }).materialize(definition);
  const session = await instance.adapter.createSession(sessionInput);
  const output = collect(session.startTurn(turn).outputs);
  let opening: Promise<unknown> | undefined;
  try {
    await started.promise;
    opening = Promise.resolve(instance.adapter.createSession({ ...sessionInput, sessionId: parseAgentSessionId('owned:opening') }));
    const received = opening.then(() => 'opened', () => 'rejected');
    await entered.promise;
    const disposal = instance.dispose();
    const settlement = await Promise.race([canceled.promise.then(() => 'canceled'), delay(150, 'pending')]);
    release.resolve();
    await disposal;
    assert.equal(settlement, 'canceled');
    assert.equal(await received, 'rejected');
    assert.equal(sdk.calls.close.length, 2);
    assert.equal(events(await output).findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'canceled');
  } finally {
    release.resolve();
    finished.resolve();
    await Promise.allSettled([opening, output, instance.dispose()]);
  }
});
