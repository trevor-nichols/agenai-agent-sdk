// ------------------------------------------------------------------------------------------------
//                grokBuildInteractionControl.test.ts - Grok capabilities, catalogs and native /compact
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseAgentOperationInvocationId,
  parseAgentRequestFieldId,
  parseAgentTurnId,
  type AgentOperationInvocation,
} from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';

import { GROK_BUILD_OPERATION_CATALOG } from '../src/node/interactionCatalog.js';
import { createGrokBuildAdapterHarness, GROK_BUILD_EDIT_OPTIONS, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { readGrokBuildFixture, replayGrokBuildTurn, type GrokBuildPeerTurn, type GrokBuildRecordedStep } from '@agen-ai/provider-grok-build/testing';

function invocation(sequence = 1): AgentOperationInvocation {
  return {
    invocationId: parseAgentOperationInvocationId(`grok-build-compaction-${sequence}`),
    operationId: GROK_BUILD_OPERATION_CATALOG.operations[0]!.operationId,
    expectedRevision: 1,
    values: [],
  };
}

async function compact(session: AgentProviderSession, sequence: number, signal?: AbortSignal) {
  assert.equal(session.operations.kind, 'supported');
  if (session.operations.kind !== 'supported') throw new Error('missing operations');
  const outputs: AgentProviderOutput[] = [];
  const result = await session.operations.invokeOperation({
    invocation: invocation(sequence),
    observationTurnId: parseAgentTurnId(`grok-build-compaction-${sequence}`),
    ...(signal ? { signal } : {}),
    onOutput: (output) => { outputs.push(output); },
  });
  return { result, outputs };
}

const types = (outputs: readonly AgentProviderOutput[]) =>
  outputs.map((output) => output.kind === 'event' ? output.event.type : output.kind);

for (const stopReason of ['refusal', 'max_tokens', 'max_turn_requests'] as const) {
  test(`Grok compaction reports ${stopReason} as a definitive failure`, async (t) => {
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
      async onPrompt(turn) { return { stopReason, _meta: { promptId: turn.promptId } }; },
    } });
    t.after(harness.cleanup);
    const { result, outputs } = await compact(await harness.openSession(), 6);
    assert.equal(result.invocationId, 'grok-build-compaction-6');
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, stopReason === 'refusal' ? 'grok_build_compaction_refused' : 'grok_build_compaction_limit_reached');
    assert.equal(outputs.some((output) => output.kind === 'event' && output.event.type === 'item.completed'), false);
  });
}

test('Grok compaction preserves a definitive refusal after the caller asks to cancel', async (t) => {
  const entered = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { limits: { cancelGraceMs: 500 } }, script: {
    async onPrompt(turn) {
      entered.resolve();
      await canceled.promise;
      return { stopReason: 'refusal', _meta: { promptId: turn.promptId } };
    },
    onCancel: () => canceled.resolve(),
  } });
  t.after(async () => { canceled.resolve(); await harness.cleanup(); });
  const session = await harness.openSession();
  const controller = new AbortController();
  const operation = compact(session, 7, controller.signal);
  await entered.promise;
  controller.abort();
  const { result } = await operation;
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'grok_build_compaction_refused');
  assert.equal(harness.peer.received.filter(({ method }) => method === 'session/cancel').length, 1);
});

test('compact-context sends Grok\'s own /compact and maps the recorded 1.0.88 lifecycle', async () => {
  let workspace = '';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      onPrompt: (turn) => replayGrokBuildTurn(turn,
        readGrokBuildFixture<{ turn: GrokBuildRecordedStep[] }>('v1.0.88/compact.json', workspace).turn),
    },
  });
  workspace = harness.workspaceRoot;
  try {
    const session = await harness.openSession();
    const { result, outputs } = await compact(session, 1);
    assert.deepEqual(result, { invocationId: 'grok-build-compaction-1', status: 'completed' });
    assert.deepEqual(types(outputs), ['item.completed', 'usage.observed']);
    const [compaction, usage] = outputs;
    assert.ok(compaction?.kind === 'event' && compaction.event.type === 'item.completed');
    if (compaction?.kind === 'event' && compaction.event.type === 'item.completed') {
      assert.equal(compaction.event.payload.itemKind, 'context_compaction');
      assert.equal(compaction.event.payload.details.trigger, 'manual');
    }
    assert.ok(usage?.kind === 'event' && usage.event.type === 'usage.observed');
    if (usage?.kind === 'event' && usage.event.type === 'usage.observed') {
      assert.deepEqual(usage.event.payload.measurement, { kind: 'unavailable', reasons: ['not_reported'] });
    }
    const prompt = harness.peer.received.find((message) => message.method === 'session/prompt');
    assert.deepEqual((prompt?.params as { prompt: unknown }).prompt, [{ type: 'text', text: '/compact' }]);
    assert.equal(((prompt?.params as { _meta: { promptId: string } })._meta).promptId, 'agenai-operation-grok-build-compaction-1');
  } finally {
    await harness.cleanup();
  }
});

test('canceling compaction sends Grok\'s own cancel and reports a canceled operation', async () => {
  const canceled = Promise.withResolvers<void>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn) {
        await canceled.promise;
        return { stopReason: 'cancelled', _meta: { promptId: turn.promptId } };
      },
      onCancel: () => canceled.resolve(),
    },
  });
  try {
    const session = await harness.openSession();
    const controller = new AbortController();
    const operation = compact(session, 2, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const { result } = await operation;
    assert.equal(result.status, 'canceled');
    assert.deepEqual(harness.peer.received.find((message) => message.method === 'session/cancel')?.params,
      { sessionId: '01a1ec22-3a8f-7e92-a7db-38725e98671c', _meta: { cancelTrigger: 'ctrl_c' } });
  } finally {
    await harness.cleanup();
  }
});

test('a prompt and a subagent update Grok sends during compaction wait for the member\'s next turn', async () => {
  let prompts = 0;
  let held: Promise<unknown> | null = null;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn: GrokBuildPeerTurn) {
        prompts += 1;
        const sessionId = (turn.prompt.params as { sessionId: string }).sessionId;
        if (prompts === 1) {
          turn.notify('_x.ai/session_notification', { sessionId, update: {
            sessionUpdate: 'subagent_spawned', subagent_id: 'child-1', parent_session_id: sessionId, child_session_id: 'child-1',
            subagent_type: 'general-purpose', description: 'Summarize the history',
          } });
          held = turn.request('session/request_permission', {
            sessionId, toolCall: { toolCallId: 'call-held', kind: 'edit', title: 'Edit notes.md' },
            options: GROK_BUILD_EDIT_OPTIONS.map((option) => ({ ...option })),
          });
        } else {
          assert.deepEqual(((await held) as { result: unknown }).result, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
        }
        return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
      },
    },
  });
  try {
    const session = await harness.openSession();
    const { outputs: compaction } = await compact(session, 3);
    assert.deepEqual(types(compaction).filter((type) => type === 'request.opened' || type === 'collaboration.updated'), []);
    const execution = session.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId('8') });
    const events: string[] = [];
    for await (const output of execution.outputs as AsyncIterable<AgentProviderOutput>) {
      if (output.kind !== 'event') continue;
      events.push(output.event.type);
      if (output.event.type === 'request.opened' && output.event.payload.request.requestKind === 'approval') {
        const request = output.event.payload.request;
        void execution.resolveRequest({ resolution: { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: 'allow-once' as never } });
      }
    }
    assert.ok(events.includes('collaboration.updated'));
    assert.ok(events.includes('request.opened'));
    assert.equal(events.at(-1), 'turn.completed');
  } finally {
    await harness.cleanup();
  }
});

test('Grok exiting during compaction fails the operation and releases the exited Grok', async () => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      onPrompt() {
        setTimeout(() => harness.peer.exit(1), 5);
        return new Promise(() => undefined);
      },
    },
  });
  try {
    const session = await harness.openSession();
    await assert.rejects(compact(session, 4));
    assert.equal(harness.peer.terminations.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test('an operation with values Grok does not take is refused before Grok is involved', async () => {
  const harness = createGrokBuildAdapterHarness('scripted');
  try {
    const session = await harness.openSession();
    const launches = harness.peer.launches.length;
    assert.equal(session.operations.kind, 'supported');
    if (session.operations.kind !== 'supported') return;
    const operations = session.operations;
    await assert.rejects(async () => operations.invokeOperation({
      invocation: { ...invocation(5), values: [{ fieldId: parseAgentRequestFieldId('native-command'), fieldKind: 'text', value: '/always-approve on' }] },
      observationTurnId: parseAgentTurnId('grok-build-compaction-5'),
    }));
    assert.equal(harness.peer.launches.length, launches);
    assert.equal(harness.peer.received.filter((message) => message.method === 'session/prompt').length, 0);
  } finally {
    await harness.cleanup();
  }
});

test('compaction delivers the buffered second output before a protocol failure', { timeout: 8_000 }, async (t) => {
  const firstEntered = Promise.withResolvers<void>();
  const failedOnWire = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sessionId = '01a1ec22-3a8f-7e92-a7db-38725e98671c';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    onDiagnostic(value) { if (value.reasonCode === 'grok_build_acp_protocol_failed') failedOnWire.resolve(); },
  }, script: { async onPrompt(turn) {
    const compacted = (before: number) => turn.notify('_x.ai/session_notification', {
      sessionId, update: { sessionUpdate: 'auto_compact_completed', tokens_before: before, tokens_after: 50 },
    });
    compacted(101);
    await firstEntered.promise;
    compacted(102);
    turn.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: null } });
    return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
  } } });
  t.after(async () => { firstEntered.resolve(); release.resolve(); await harness.cleanup(); });
  const session = await harness.openSession();
  assert.equal(session.operations.kind, 'supported');
  const observed: number[] = [];
  const operation = Promise.resolve(session.operations.invokeOperation({
    invocation: invocation(9), observationTurnId: parseAgentTurnId('compaction-drain'),
    async onOutput(output) {
      if (output.kind !== 'event' || output.event.type !== 'item.completed' || output.event.payload.itemKind !== 'context_compaction') return;
      if (observed.length === 0) { firstEntered.resolve(); await release.promise; }
      observed.push(output.event.payload.details.beforeTokens!);
    },
  }));
  const rejected = assert.rejects(operation);
  await failedOnWire.promise;
  const whileBlocked = await Promise.race([
    rejected.then(() => 'finished'),
    new Promise<string>((resolve) => setTimeout(resolve, 150, 'waiting for output')),
  ]);
  release.resolve();
  await rejected;
  assert.equal(whileBlocked, 'waiting for output');
  assert.deepEqual(observed, [101, 102]);
});
