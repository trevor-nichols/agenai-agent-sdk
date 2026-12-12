// ------------------------------------------------------------------------------------------------
//                requestCredentialAliases.test.ts - Grok request identifiers cross the public boundary safely
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentRequestFieldId } from '@agen-ai/agent-protocol';
import type { GrokBuildPeerMessage } from '@agen-ai/provider-grok-build/testing';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID as sessionId, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';

const key = 'test-value-0000';

for (const field of ['rpc-id', 'tool-id', 'option-id', 'asking-session', 'question-session', 'plan-session'] as const) {
  test(`Grok answers the native request when a credential is echoed in ${field}`, async (t) => {
    const origin = `child-${key}`;
    const toolCallId = field === 'tool-id' ? `command-${key}` : 'command-fixture';
    const optionId = field === 'option-id' ? `allow-once-${key}` : 'allow-once';
    let nativeAnswer: GrokBuildPeerMessage | undefined;
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      provider: { credentials: { apiKey: key } },
      script: { async onPrompt(turn) {
        if (field === 'question-session') {
          nativeAnswer = await turn.request('_x.ai/ask_user_question', { sessionId: origin,
            toolCallId: `question-${key}`,
            questions: [{ question: 'Which color?', multiSelect: false, options: [{ label: 'red' }, { label: 'blue' }] }],
          });
        } else if (field === 'plan-session') {
          nativeAnswer = await turn.request('_x.ai/exit_plan_mode', { sessionId: origin, planContent: '# Plan\n\nEdit the fixture.\n' });
        } else {
          turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId,
            kind: 'execute', title: 'Run a command', status: 'pending' } });
          nativeAnswer = await turn.request('session/request_permission', { sessionId,
            toolCall: { toolCallId, title: 'Run a command', kind: 'execute',
              ...(field === 'asking-session' ? { _meta: { 'x.ai/requestingSessionId': origin } } : {}) },
            options: [{ optionId, name: 'Allow', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }],
          }, field === 'rpc-id' ? { id: `native-${key}` } : undefined);
          turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' } });
        }
        return { stopReason: 'end_turn' };
      } },
    });
    t.after(harness.cleanup);
    const execution = (await harness.createSession()).startTurn(grokBuildTurnCommand());
    let requestCount = 0;
    let subjectItemId: string | undefined;
    const outputs = [];
    for await (const output of execution.outputs) {
      outputs.push(output);
      if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
      requestCount += 1;
      const { request } = output.event.payload;
      if (request.requestKind === 'approval' && 'itemId' in request.subject) subjectItemId = request.subject.itemId;
      const receipt = await execution.resolveRequest({ resolution: request.requestKind === 'approval'
        ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: request.options[0]!.optionId }
        : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
            answers: [{ fieldId: parseAgentRequestFieldId('question-1'), kind: 'single_select', value: 'option-1' }] },
      });
      assert.equal(receipt.status, 'delivered');
    }
    assert.equal(requestCount, 1);
    assert.ok(!JSON.stringify(outputs).includes(key));
    if (field === 'rpc-id') assert.equal(nativeAnswer?.id, `native-${key}`);
    const expected = field === 'question-session' ? { outcome: 'accepted', answers: { 'Which color?': ['red'] } }
      : field === 'plan-session' ? { outcome: 'approved' } : { outcome: { outcome: 'selected', optionId } };
    assert.deepEqual(nativeAnswer?.result, expected);
    if (subjectItemId) {
      const subject = outputs.filter((output) => output.kind === 'event' && output.event.type === 'item.started'
        && output.event.payload.itemId === subjectItemId);
      assert.equal(subject.length, 1);
    }
  });
}

test('a native mapping refusal publishes a content-free runtime error before the peer is refused', async (t) => {
  let nativeAnswer: GrokBuildPeerMessage | undefined;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { credentials: { apiKey: key } },
    script: { async onPrompt(turn) {
      nativeAnswer = await turn.request('_x.ai/ask_user_question', { sessionId, toolCallId: 'malformed-question', questions: [] });
      return { stopReason: 'end_turn' };
    } },
  });
  t.after(harness.cleanup);
  const execution = (await harness.createSession()).startTurn(grokBuildTurnCommand());
  let failure;
  for await (const output of execution.outputs) {
    if (output.kind !== 'event' || output.event.type !== 'runtime.error') continue;
    assert.equal(nativeAnswer, undefined);
    failure = output;
  }
  assert.ok(failure?.kind === 'event' && failure.event.type === 'runtime.error');
  assert.equal(failure.event.payload.error.code, 'grok_build_request_publication_failed');
  assert.deepEqual(nativeAnswer?.result, { outcome: 'cancelled' });
  assert.ok(!JSON.stringify(failure).includes(key));
});

test('credential replacement leaves an inert placeholder even if the credential is inside its spelling', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { credentials: { apiKey: 'REDACTED' } },
    script: { async onPrompt(turn) {
      for (const text of ['Keep RED', 'ACTED and ordinary text.']) turn.notify('session/update', {
        sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      });
      return { stopReason: 'end_turn' };
    } },
  });
  t.after(harness.cleanup);
  const outputs = await Array.fromAsync((await harness.createSession()).startTurn(grokBuildTurnCommand()).outputs);
  assert.equal(outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'content.delta'
    ? [output.event.payload.delta] : []).join(''), 'Keep [REDACTED] and ordinary text.');
});

test('a private native workspace identifier still receives the chosen folder trust answer', { timeout: 6_000 }, async (t) => {
  let nativeAnswer: GrokBuildPeerMessage | undefined;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { credentials: { apiKey: key }, limits: { requestTimeoutMs: 1_000 } },
    script: { onRequest(message, _notify, request) {
      if (message.method !== 'session/new') return;
      return request('_x.ai/folder_trust/request', { sessionId, cwd: harness.workspaceRoot,
        workspace: `${harness.workspaceRoot}/private-${key}`, configKinds: ['hooks'],
      }).then((answer) => { nativeAnswer = answer; return { sessionId }; });
    } },
  });
  t.after(harness.cleanup);
  const { adapter } = await harness.instance;
  const { grokBuildSessionContext } = await import('./support/grokBuildAdapterTestHarness.js');
  let shown = false;
  const session = await adapter.createSession({ ...grokBuildSessionContext(undefined, harness.workspaceRoot), onBindingCreated() {},
    interactions: { async onRequest(interaction) {
      const { request } = interaction;
      assert.equal(request.kind, 'decision');
      assert.ok(!JSON.stringify(request).includes(key));
      assert.match(request.description ?? '', /private-\[REDACTED\]/u);
      assert.equal((await interaction.respond({ kind: 'decision', choiceId: request.choices[0].choiceId })).status, 'delivered');
      shown = true;
    } } });
  await session.close({ reason: 'idle' });
  assert.ok(shown);
  assert.deepEqual(nativeAnswer?.result, { outcome: 'trust' });
});

test('an echoed background prompt identifier preserves its native usage evidence', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { credentials: { apiKey: key } },
    script: { async onPrompt(turn) {
      turn.notify('_x.ai/session_notification', { sessionId, update: {
        sessionUpdate: 'turn_completed', prompt_id: `background-${key}`, stop_reason: 'end_turn',
        usage: { inputTokens: 12, outputTokens: 3, modelCalls: 1 },
      } });
      return { stopReason: 'end_turn' };
    } },
  });
  t.after(harness.cleanup);
  const outputs = await Array.fromAsync((await harness.createSession()).startTurn(grokBuildTurnCommand()).outputs);
  assert.ok(outputs.some((entry) => entry.kind === 'event' && entry.event.type === 'usage.observed'
    && entry.event.payload.measurement.kind === 'snapshot'));
  assert.ok(!JSON.stringify(outputs).includes(key));
});
