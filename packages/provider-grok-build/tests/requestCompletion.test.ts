// ------------------------------------------------------------------------------------------------
//                requestCompletion.test.ts - A native terminal item follows its approval's retirement
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentEvent, AgentRequest } from '@agen-ai/agent-protocol';
import type { GrokBuildPeerTurn } from '@agen-ai/provider-grok-build/testing';

import {
  createGrokBuildAdapterHarness, GROK_BUILD_EDIT_OPTIONS, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand,
} from './support/grokBuildAdapterTestHarness.js';
import { done, select } from './support/grokBuildRequestTestSupport.js';

const sessionId = GROK_BUILD_TEST_THREAD_ID;
const toolCallId = 'native-edit-terminal';
const sentinel = 'The tool update has reached the reader.';

for (const exit of ['answer', 'withdrawal', 'retirement', 'completion notification', 'prompt response', 'interrupt', 'session end'] as const) {
  test(`Grok preserves a buffered terminal tool update after request ${exit}`, { timeout: 8_000 }, async (t) => {
    const nativeTurn = Promise.withResolvers<GrokBuildPeerTurn>();
    const finish = Promise.withResolvers<void>();
    const opened = Promise.withResolvers<AgentRequest>();
    const buffered = Promise.withResolvers<void>();
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
      async onPrompt(turn) {
        const toolCall = { toolCallId, title: 'Edit notes', kind: 'edit' };
        turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', ...toolCall } });
        void turn.request('session/request_permission', { sessionId, toolCall,
          options: GROK_BUILD_EDIT_OPTIONS.map((option) => ({ ...option })),
        }, { acknowledge: false });
        nativeTurn.resolve(turn);
        await finish.promise;
        return exit === 'interrupt' ? { ...done(turn), stopReason: 'cancelled' } : done(turn);
      },
      onCancel() { finish.resolve(); },
    } });
    t.after(async () => { finish.resolve(); await harness.cleanup(); });
    const command = grokBuildTurnCommand();
    const execution = await harness.startTurn(command);
    const events: AgentEvent[] = [];
    const reading = (async () => {
      for await (const output of execution.outputs) {
        if (output.kind !== 'event') continue;
        const { event } = output;
        events.push(event);
        if (event.type === 'request.opened') opened.resolve(event.payload.request);
        if (event.type === 'content.delta' && event.payload.delta === sentinel) buffered.resolve();
      }
    })();
    void reading.catch(() => undefined);
    const [turn, request] = await Promise.all([nativeTurn.promise, opened.promise]);
    turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: sentinel } }],
    } });
    await buffered.promise;
    assert.equal(events.some(({ type }) => type === 'item.completed'), false);

    if (exit === 'answer') {
      assert.deepEqual(await execution.resolveRequest({ resolution: select(request, 'allow-once') }), { status: 'delivered' });
    } else if (exit === 'withdrawal') {
      turn.notify('$/cancel_request', { requestId: 1_000 });
    } else if (exit === 'retirement') {
      turn.notify('_x.ai/session_notification', { sessionId, update: { sessionUpdate: 'interaction_resolved', tool_call_id: toolCallId } });
    } else if (exit === 'completion notification') {
      turn.notify('_x.ai/session_notification', { sessionId, update: {
        sessionUpdate: 'turn_completed', prompt_id: turn.promptId, stop_reason: 'end_turn',
      } });
    } else if (exit === 'interrupt') {
      assert.deepEqual(await harness.interruptTurn({ turnId: command.turnId, reason: 'user_requested' }), { status: 'canceled' });
    } else if (exit === 'session end') {
      harness.peer.exit(1);
    }
    finish.resolve();
    if (exit === 'session end') await assert.rejects(reading);
    else await reading;

    const relevant = events.flatMap((event) => {
      if ((event.type === 'item.started' || event.type === 'item.completed') && event.providerRefs?.itemId === toolCallId) {
        return [`${event.type}:${event.payload.status}`];
      }
      if (event.type === 'request.opened' || event.type === 'request.unavailable') return [event.type];
      if (event.type === 'turn.completed') return [`${event.type}:${event.payload.outcome}`];
      return [];
    });
    assert.deepEqual(relevant, [
      'item.started:pending', 'request.opened',
      ...(exit === 'answer' ? [] : ['request.unavailable']),
      'item.completed:completed',
      ...(exit === 'session end' ? [] : [exit === 'interrupt' ? 'turn.completed:canceled' : 'turn.completed:completed']),
    ]);
  });
}
