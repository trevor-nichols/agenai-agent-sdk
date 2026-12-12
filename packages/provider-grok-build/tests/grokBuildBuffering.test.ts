// ------------------------------------------------------------------------------------------------
//                grokBuildBuffering.test.ts - Grok messages Hostd holds stay within item and byte budgets
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationInvocationId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';

import { GROK_BUILD_OPERATION_CATALOG } from '../src/node/interactionCatalog.js';
import { createGrokBuildNativeRequestHandler, type GrokBuildNativeRequest } from '../src/node/nativeRequests.js';
import { createGrokBuildAdapterHarness, GROK_BUILD_EDIT_OPTIONS, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import type { GrokBuildJson, GrokBuildPeerMessage, GrokBuildPeerTurn } from '@agen-ai/provider-grok-build/testing';

const MAIN = GROK_BUILD_TEST_THREAD_ID;
const MIB = 1_024 * 1_024;
const CANCELLED = { outcome: { outcome: 'cancelled' } };

const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const done = (turn: GrokBuildPeerTurn) => ({ stopReason: 'end_turn', _meta: { promptId: turn.promptId } });
const permission = (toolCallId: string, padding = '') => ({
  sessionId: MAIN,
  toolCall: { toolCallId, kind: 'edit', title: `Edit ${toolCallId}`, rawInput: { padding } },
  options: GROK_BUILD_EDIT_OPTIONS.map((option) => ({ ...option })),
});
/** A hook report the turn maps to nothing, so only the buffer's own budget can refuse it. */
const hookReport = (output: string): GrokBuildJson => ({ sessionId: MAIN, update: { sessionUpdate: 'hook_execution', event_name: 'pre_tool_use', output } });

function answerOf(request: Promise<GrokBuildPeerMessage> | null | undefined, milliseconds = 2_000) {
  return Promise.race([request?.then((message) => message.result ?? message.error), delay(milliseconds).then(() => 'unanswered')]);
}

function usageReasons(events: readonly AgentEvent[]) {
  return events.flatMap((event) => event.type === 'usage.observed' && event.payload.measurement.kind === 'unavailable'
    ? [event.payload.measurement.reasons] : []);
}

test('a turn whose unread Grok messages exceed their byte budget ends uncertain and Grok\'s request still gets its cancel', async () => {
  const sent = Promise.withResolvers<void>();
  let late: Promise<GrokBuildPeerMessage> | undefined;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn) {
        for (let index = 0; index < 5; index += 1) turn.notify('_x.ai/session_notification', hookReport('x'.repeat(7 * MIB)));
        late = turn.request('session/request_permission', permission('call-late'));
        sent.resolve();
        await delay(50);
        return done(turn);
      },
    },
  });
  try {
    const execution = await harness.startTurn(grokBuildTurnCommand());
    const outputs = (execution.outputs as AsyncIterable<AgentProviderOutput>)[Symbol.asyncIterator]();
    const events: AgentEvent[] = [];
    const first = await outputs.next();
    if (!first.done && first.value.kind === 'event') events.push(first.value.event);
    await sent.promise;
    await delay(200);
    await assert.rejects(async () => {
      for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
        if (next.value.kind === 'event') events.push(next.value.event);
      }
    }, { name: 'ProviderTurnUncertaintyError' });
    assert.deepEqual(usageReasons(events), [['observation_interrupted']]);
    assert.deepEqual(await answerOf(late), CANCELLED);
  } finally {
    await harness.cleanup();
  }
});

test('requests held between turns beyond their byte budget get Grok\'s cancel at once; the rest open next turn', async () => {
  let prompts = 0;
  const firstPrompt = Promise.withResolvers<GrokBuildPeerTurn>();
  const held: Promise<GrokBuildPeerMessage>[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn) {
        prompts += 1;
        if (prompts === 1) firstPrompt.resolve(turn);
        else await Promise.all(held.slice(0, 2));
        return done(turn);
      },
    },
  });
  try {
    const session = await harness.openSession();
    await Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs as AsyncIterable<AgentProviderOutput>);
    const idle = await firstPrompt.promise;
    for (const id of ['call-a', 'call-b', 'call-c']) held.push(idle.request('session/request_permission', permission(id, 'p'.repeat(7 * MIB))));
    assert.deepEqual(await answerOf(held[2]), CANCELLED);
    const execution = session.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId('5') });
    const opened: string[] = [];
    for await (const output of execution.outputs as AsyncIterable<AgentProviderOutput>) {
      if (output.kind !== 'event' || output.event.type !== 'request.opened' || output.event.payload.request.requestKind !== 'approval') continue;
      opened.push(output.event.payload.request.prompt);
      void execution.resolveRequest({ resolution: {
        requestKind: 'approval', requestId: output.event.payload.request.requestId, disposition: 'selected', optionId: 'allow-once' as never,
      } });
    }
    assert.deepEqual(opened, ['Grok asks for permission: Edit call-a', 'Grok asks for permission: Edit call-b']);
  } finally {
    await harness.cleanup();
  }
});

test('usage and subagent statuses the idle buffer cannot keep make the next turn report them as lost', async () => {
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
    const idle = await firstPrompt.promise;
    for (let index = 0; index < 256; index += 1) {
      idle.notify('_x.ai/session_notification', { sessionId: MAIN, update: {
        sessionUpdate: 'subagent_finished', subagent_id: `child-${index}`, child_session_id: `child-${index}`, status: 'completed',
      } });
    }
    idle.notify('_x.ai/session_notification', { sessionId: MAIN, update: {
      sessionUpdate: 'turn_completed', prompt_id: 'grok-background-wake', stop_reason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 2, modelCalls: 1, modelUsage: { 'grok-4.7': {} } },
    } });
    idle.notify('_x.ai/session_notification', { sessionId: MAIN, update: {
      sessionUpdate: 'subagent_finished', subagent_id: 'child-late', child_session_id: 'child-late', status: 'completed',
    } });
    const outputs = await Array.fromAsync(session.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId('5') }).outputs as AsyncIterable<AgentProviderOutput>);
    const events = outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
    assert.deepEqual(events.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []), ['grok_build_idle_updates_dropped']);
    assert.deepEqual(usageReasons(events), [['observation_interrupted']]);
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.cleanup();
  }
});

test('requests Grok withdrew while they waited give back their place, so a live approval after 64 of them still opens', async () => {
  const liveSent = Promise.withResolvers<void>();
  const withdrawn: GrokBuildJson[] = [];
  let live: Promise<GrokBuildPeerMessage> | undefined;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn) {
        // The peer numbers its requests from 1000; the first stays open for the member.
        const first = turn.request('session/request_permission', permission('call-first'));
        // Batches stay below the transport's 16 concurrent requests and each waits before Grok withdraws it.
        for (let batch = 0; batch < 8; batch += 1) {
          const waiting = Array.from({ length: 8 }, (_, index) =>
            turn.request('session/request_permission', permission(`call-withdrawn-${batch * 8 + index}`)));
          await delay(20);
          for (let index = 0; index < 8; index += 1) turn.notify('$/cancel_request', { requestId: 1_001 + batch * 8 + index });
          for (const answer of await Promise.all(waiting)) withdrawn.push(answer.result ?? null);
        }
        live = turn.request('session/request_permission', permission('call-live'));
        liveSent.resolve();
        await Promise.all([first, live]);
        return done(turn);
      },
    },
  });
  try {
    const execution = await harness.startTurn(grokBuildTurnCommand());
    const opened: string[] = [];
    let liveBeforeFirstAnswer: Promise<unknown> | undefined;
    // The turn reads Grok's requests only while its outputs are read, so the member answers asynchronously.
    for await (const output of execution.outputs as AsyncIterable<AgentProviderOutput>) {
      if (output.kind !== 'event' || output.event.type !== 'request.opened' || output.event.payload.request.requestKind !== 'approval') continue;
      const { prompt, requestId } = output.event.payload.request;
      opened.push(prompt);
      const answer = () => execution.resolveRequest({ resolution: {
        requestKind: 'approval', requestId, disposition: 'selected', optionId: 'allow-once' as never,
      } });
      if (opened.length > 1) {
        void answer();
        continue;
      }
      liveBeforeFirstAnswer = liveSent.promise.then(() => answerOf(live, 200));
      void liveBeforeFirstAnswer.then(answer);
    }
    assert.deepEqual(withdrawn, Array.from({ length: 64 }, () => CANCELLED));
    assert.equal(await liveBeforeFirstAnswer, 'unanswered');
    assert.deepEqual(opened, ['Grok asks for permission: Edit call-first', 'Grok asks for permission: Edit call-live']);
  } finally {
    await harness.cleanup();
  }
});

test('a request Hostd answered keeps none of Grok\'s payload', async () => {
  const received: GrokBuildNativeRequest[] = [];
  const handler = createGrokBuildNativeRequestHandler('permission', (request) => { received.push(request); }, () => 1);
  const answer = handler({
    id: 7, method: 'session/request_permission', params: permission('call-large', 'p'.repeat(MIB)),
    signal: new AbortController().signal, settled: Promise.resolve(),
  });
  const [request] = received;
  assert.ok(request);
  assert.equal(request.params.sessionId, MAIN);
  assert.ok(request.retainedBytes > MIB);
  request.enterAnswer({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
  assert.deepEqual(await answer, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
  assert.deepEqual(request.params, {});
});

async function compactWithSlowOutput(session: AgentProviderSession, release: Promise<void>) {
  assert.equal(session.operations.kind, 'supported');
  if (session.operations.kind !== 'supported') throw new Error('missing operations');
  const outputs: AgentProviderOutput[] = [];
  const result = session.operations.invokeOperation({
    invocation: {
      invocationId: parseAgentOperationInvocationId('grok-build-compaction-backlog'),
      operationId: GROK_BUILD_OPERATION_CATALOG.operations[0]!.operationId, expectedRevision: 1, values: [],
    },
    observationTurnId: parseAgentTurnId('grok-build-compaction-backlog'),
    async onOutput(output) {
      outputs.push(output);
      await release;
    },
  });
  return { result, outputs };
}

test('compaction notifications a slow output callback cannot take fail the operation with usage uncertain', async () => {
  const release = Promise.withResolvers<void>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn) {
        turn.notify('_x.ai/session_notification', { sessionId: MAIN, update: {
          sessionUpdate: 'auto_compact_completed', prompt_id: turn.promptId, tokens_before: 1_000, tokens_after: 100,
        } });
        for (let index = 0; index < 300; index += 1) {
          turn.notify('_x.ai/session_notification', { sessionId: MAIN, update: { sessionUpdate: 'response_completed', prompt_id: turn.promptId } });
        }
        await delay(50);
        release.resolve();
        return done(turn);
      },
    },
  });
  try {
    const session = await harness.openSession();
    const { result, outputs } = await compactWithSlowOutput(session, release.promise);
    await assert.rejects(Promise.resolve(result), (error: Error) =>
      (error.cause as { reasonCode?: string } | undefined)?.reasonCode === 'grok_build_compaction_output_backlog_exceeded');
    const events = outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
    assert.deepEqual(events.map((event) => event.type), ['item.completed', 'usage.observed']);
    assert.deepEqual(usageReasons(events), [['observation_interrupted']]);
    assert.equal(harness.peer.terminations.length, 1);
  } finally {
    await harness.cleanup();
  }
});
