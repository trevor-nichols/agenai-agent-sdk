// ------------------------------------------------------------------------------------------------
//                grokBuildRequestLifecycle.test.ts - Every Grok request is answered once, never after Grok resolved it
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createGrokBuildAdapterHarness, GROK_BUILD_EDIT_OPTIONS, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { readProviderOutputs } from './support/providerExecutionReader.js';
import type { GrokBuildJson, GrokBuildPeerMessage, GrokBuildPeerTurn } from '@agen-ai/provider-grok-build/testing';

const MAIN = GROK_BUILD_TEST_THREAD_ID;
const CHILD = '01a1ec1f-0f99-7bb2-8f21-8d309241be4a';
const CANCELLED = { outcome: { outcome: 'cancelled' } };

const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const done = (turn: GrokBuildPeerTurn) => ({ stopReason: 'end_turn', _meta: { promptId: turn.promptId } });
const update = (sessionId: string, value: Record<string, GrokBuildJson>) => ({ sessionId, update: value });
const permission = (toolCallId: string, requestingSessionId = MAIN) => ({
  sessionId: MAIN,
  toolCall: { toolCallId, kind: 'edit', title: `Edit ${toolCallId}`, _meta: { 'x.ai/requestingSessionId': requestingSessionId } },
  options: GROK_BUILD_EDIT_OPTIONS.map((option) => ({ ...option })),
});

/** Grok's answer, or `unanswered` if none reached it in time. */
function answerOf(request: Promise<GrokBuildPeerMessage> | null, milliseconds = 1_000) {
  return Promise.race([request?.then((message) => message.result ?? message.error), delay(milliseconds).then(() => 'unanswered')]);
}

test('a subagent request Grok resolved itself while it waited never opens and gets Grok\'s cancel', async () => {
  const resolvedByGrok = Promise.withResolvers<void>();
  let childAnswer: Promise<GrokBuildPeerMessage> | null = null;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn) {
        turn.notify('_x.ai/session_notification', update(MAIN, {
          sessionUpdate: 'subagent_spawned', subagent_id: CHILD, attempt_id: 'at1.child', parent_session_id: MAIN,
          child_session_id: CHILD, subagent_type: 'general-purpose', description: 'Move notes.txt',
        }));
        turn.notify('_x.ai/session_notification', update(MAIN, { sessionUpdate: 'pending_interaction', tool_call_id: 'call-parent', kind: 'permission' }));
        const parentAnswer = turn.request('session/request_permission', permission('call-parent'));
        turn.notify('_x.ai/session_notification', update(CHILD, { sessionUpdate: 'pending_interaction', tool_call_id: 'call-child', kind: 'permission' }));
        childAnswer = turn.request('session/request_permission', permission('call-child', CHILD));
        await delay(20);
        turn.notify('_x.ai/session_notification', update(CHILD, { sessionUpdate: 'interaction_resolved', tool_call_id: 'call-child' }));
        turn.notify('_x.ai/session_notification', update(MAIN, {
          sessionUpdate: 'subagent_finished', subagent_id: CHILD, attempt_id: 'at1.child', child_session_id: CHILD, status: 'cancelled',
        }));
        resolvedByGrok.resolve();
        await parentAnswer;
        return done(turn);
      },
    },
  });
  try {
    const execution = await harness.startTurn(grokBuildTurnCommand());
    const events: AgentEvent[] = [];
    for await (const output of execution.outputs as AsyncIterable<AgentProviderOutput>) {
      if (output.kind !== 'event') continue;
      events.push(output.event);
      if (output.event.type !== 'request.opened' || output.event.payload.request.requestKind !== 'approval') continue;
      const { requestId } = output.event.payload.request;
      // The member answers the parent only after Grok resolved the subagent's prompt.
      void resolvedByGrok.promise.then(() => execution.resolveRequest({
        resolution: { requestKind: 'approval', requestId, disposition: 'selected', optionId: 'allow-once' as never },
      }));
    }
    assert.deepEqual(events.flatMap((event) => event.type === 'request.opened' ? [event.payload.request.prompt] : []),
      ['Grok asks for permission: Edit call-parent']);
    assert.deepEqual(await answerOf(childAnswer), CANCELLED);
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.cleanup();
  }
});

test('a request from a subagent attempt that already finished gets Grok\'s cancel and never opens', async () => {
  let late: Promise<GrokBuildPeerMessage> | null = null;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn) {
        turn.notify('_x.ai/session_notification', update(MAIN, {
          sessionUpdate: 'subagent_spawned', subagent_id: CHILD, parent_session_id: MAIN, child_session_id: CHILD, description: 'Read',
        }));
        turn.notify('_x.ai/session_notification', update(MAIN, {
          sessionUpdate: 'subagent_finished', subagent_id: CHILD, child_session_id: CHILD, status: 'completed',
        }));
        late = turn.request('session/request_permission', permission('call-late', CHILD));
        await delay(20);
        return done(turn);
      },
    },
  });
  try {
    const events = await Array.fromAsync((await harness.startTurn(grokBuildTurnCommand())).outputs as AsyncIterable<AgentProviderOutput>);
    assert.equal(events.some((output) => output.kind === 'event' && output.event.type === 'request.opened'), false);
    assert.deepEqual(await answerOf(late), CANCELLED);
  } finally {
    await harness.cleanup();
  }
});

test('closing an idle session answers a request Grok opened between turns before Grok stops', async () => {
  const firstPrompt = Promise.withResolvers<GrokBuildPeerTurn>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn) {
        firstPrompt.resolve(turn);
        return done(turn);
      },
    },
  });
  try {
    const session = await harness.openSession();
    await Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs as AsyncIterable<AgentProviderOutput>);
    const between = (await firstPrompt.promise).request('session/request_permission', permission('call-between'));
    await session.close({ reason: 'other' });
    assert.deepEqual(await answerOf(between), CANCELLED);
    assert.equal(harness.peer.terminations.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test('closing a session mid-prompt answers Grok\'s open prompt with its own cancel and cancels the prompt before Grok stops', async () => {
  const harness = createGrokBuildAdapterHarness('permission', [], [], { script: { onCancel: () => undefined } });
  try {
    const session = await harness.openSession();
    const execution = session.startTurn(grokBuildTurnCommand());
    await Array.fromAsync(readProviderOutputs(execution.outputs));
    await session.close({ reason: 'other' });
    assert.deepEqual(harness.permissionDecisions, ['cancelled']);
    assert.deepEqual(harness.peer.received.filter((message) => message.method === 'session/cancel').map((message) => message.params),
      [{ sessionId: GROK_BUILD_TEST_THREAD_ID, _meta: { cancelTrigger: 'ctrl_c' } }]);
    assert.equal(harness.peer.terminations.length, 1);
  } finally {
    await harness.cleanup();
  }
});
