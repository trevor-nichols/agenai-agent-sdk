// ------------------------------------------------------------------------------------------------
//                requestSettlement.test.ts - Grok reply receipts follow the native write boundary
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import test from 'node:test';
import { setImmediate as nextIoTurn } from 'node:timers/promises';
import type { AgentRequestResolutionResult } from '@agen-ai/agent-runtime';

import {
  createGrokBuildAdapterHarness, GROK_BUILD_EDIT_OPTIONS, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand,
} from './support/grokBuildAdapterTestHarness.js';
import { done, select } from './support/grokBuildRequestTestSupport.js';

const sessionId = GROK_BUILD_TEST_THREAD_ID;
const expectedReply = { outcome: { outcome: 'selected', optionId: 'allow-once' } };
const permission = (toolCallId: string) => ({
  sessionId, toolCall: { toolCallId, title: 'Edit a file', kind: 'edit' },
  options: GROK_BUILD_EDIT_OPTIONS.map((option) => ({ ...option })),
});

async function receiptBeforeRelease(input: Promise<AgentRequestResolutionResult>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([input, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 1_500); })]);
  } finally { clearTimeout(timer); }
}

test('a completed pending Grok reply delivers before any retirement or prompt completion', { timeout: 6_000 }, async (t) => {
  const allowNext = Promise.withResolvers<boolean>();
  const allowEnd = Promise.withResolvers<void>();
  const firstAnswer = Promise.withResolvers<unknown>();
  const secondAnswer = Promise.withResolvers<unknown>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { async onPrompt(turn) {
    firstAnswer.resolve((await turn.request('session/request_permission', permission('first'), { acknowledge: false })).result);
    if (!await allowNext.promise) return done(turn);
    turn.notify('_x.ai/session_notification', { sessionId,
      update: { sessionUpdate: 'interaction_resolved', tool_call_id: 'first' },
    });
    secondAnswer.resolve((await turn.request('session/request_permission', permission('second'), { acknowledge: false })).result);
    await allowEnd.promise;
    return done(turn);
  } } });
  t.after(async () => { allowNext.resolve(false); allowEnd.resolve(); await harness.cleanup(); });
  const execution = await harness.startTurn(grokBuildTurnCommand());
  const receipts = [Promise.withResolvers<AgentRequestResolutionResult>(), Promise.withResolvers<AgentRequestResolutionResult>()];
  let opened = 0;
  const closed = Array.fromAsync(execution.outputs, (output) => {
    if (output.kind === 'event' && output.event.type === 'request.opened') {
      const receipt = receipts[opened++]!;
      void execution.resolveRequest({ resolution: select(output.event.payload.request, 'allow-once') }).then(receipt.resolve, receipt.reject);
    }
    return output;
  });
  try {
    assert.deepEqual(await receiptBeforeRelease(receipts[0]!.promise), { status: 'delivered' });
    assert.deepEqual(await firstAnswer.promise, expectedReply);
    allowNext.resolve(true);
    assert.deepEqual(await receiptBeforeRelease(receipts[1]!.promise), { status: 'delivered' });
    assert.deepEqual(await secondAnswer.promise, expectedReply);
  } finally { allowNext.resolve(false); allowEnd.resolve(); await closed; }
});

for (const nativeEvent of ['retirement', 'cancellation', 'replacement', 'prompt end', 'turn completion notification'] as const) {
  test(`a held Grok response write stays uncertain after native ${nativeEvent}`, { timeout: 6_000 }, async (t) => {
    const writeEntered = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    const finishPrompt = Promise.withResolvers<void>();
    const peerAnswer = Promise.withResolvers<unknown>();
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      provider: { processFactory(launch) {
        const child = harness.peer.processFactory(launch);
        const stdin = new Writable({ write(chunk: Buffer, _encoding, callback) {
          const { method, id } = JSON.parse(chunk.toString('utf8'));
          if (method === undefined && id === 1_000) {
            writeEntered.resolve();
            void releaseWrite.promise.then(() => child.stdin.write(chunk, callback));
          } else child.stdin.write(chunk, callback);
        } });
        return { ...child, stdin, async terminate() { stdin.destroy(); await child.terminate(); } };
      } },
      script: { async onPrompt(turn) {
        const answer = turn.request('session/request_permission', permission('held-tool'), { acknowledge: false });
        void answer.then(({ result }) => peerAnswer.resolve(result), peerAnswer.reject);
        await writeEntered.promise;
        if (nativeEvent === 'prompt end') return done(turn);
        if (nativeEvent === 'cancellation') turn.notify('$/cancel_request', { requestId: 1_000 });
        else if (nativeEvent === 'turn completion notification') turn.notify('_x.ai/session_notification', { sessionId, update: {
          sessionUpdate: 'turn_completed', prompt_id: turn.promptId, stop_reason: 'end_turn',
        } });
        else turn.notify('_x.ai/session_notification', { sessionId, update: {
          sessionUpdate: nativeEvent === 'retirement' ? 'interaction_resolved' : 'pending_interaction',
          tool_call_id: 'held-tool',
        } });
        await finishPrompt.promise;
        return done(turn);
      } },
    });
    t.after(async () => { releaseWrite.resolve(); finishPrompt.resolve(); await harness.cleanup(); });
    const execution = await harness.startTurn(grokBuildTurnCommand());
    const receipt = Promise.withResolvers<AgentRequestResolutionResult>();
    const closed = Array.fromAsync(execution.outputs, (output) => {
      if (output.kind === 'event' && output.event.type === 'request.opened') {
        void execution.resolveRequest({ resolution: select(output.event.payload.request, 'allow-once') }).then(receipt.resolve, receipt.reject);
      }
      return output;
    });
    try {
      const result = await receiptBeforeRelease(receipt.promise);
      assert.equal(result?.status, 'delivery_uncertain');
      if (result.status === 'delivery_uncertain') assert.equal(result.error.code, 'grok_build_request_delivery_unconfirmed');
      assert.deepEqual(harness.peer.received.filter(({ id, method }) => id === 1_000 && method === undefined), []);
      releaseWrite.resolve();
      assert.deepEqual(await peerAnswer.promise, expectedReply);
    } finally { releaseWrite.resolve(); finishPrompt.resolve(); await closed; }
  });
}

for (const terminal of ['prompt response', 'completion notification'] as const) {
  test(`a native ${terminal} withdraws an open Grok approval before any answer enters`, { timeout: 6_000 }, async (t) => {
    const complete = Promise.withResolvers<void>();
    const completionSent = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<unknown>();
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { async onPrompt(turn) {
      void turn.request('session/request_permission', permission('ending-tool'), { acknowledge: false })
        .then(({ result }) => answer.resolve(result), answer.reject);
      await complete.promise;
      if (terminal === 'completion notification') {
        turn.notify('_x.ai/session_notification', { sessionId, update: {
          sessionUpdate: 'turn_completed', prompt_id: turn.promptId, stop_reason: 'end_turn',
        } });
        completionSent.resolve();
        await finish.promise;
      } else completionSent.resolve();
      return done(turn);
    } } });
    t.after(async () => { complete.resolve(); finish.resolve(); await harness.cleanup(); });
    const execution = await harness.startTurn(grokBuildTurnCommand());
    const reader = execution.outputs[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = await reader.next();
        assert.equal(next.done, false);
        const output = next.value;
        if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
        const resolution = select(output.event.payload.request, 'allow-once');
        complete.resolve();
        await completionSent.promise;
        await nextIoTurn();
        const receipt = await execution.resolveRequest({ resolution });
        const wireResult = await answer.promise;
        assert.deepEqual([receipt.status, 'requestState' in receipt && receipt.requestState, wireResult],
          ['rejected', 'unavailable', { outcome: { outcome: 'cancelled' } }]);
        break;
      }
    } finally {
      complete.resolve();
      finish.resolve();
      while (!(await reader.next()).done) { /* Release the paused public reader through terminal settlement. */ }
    }
  });
}
