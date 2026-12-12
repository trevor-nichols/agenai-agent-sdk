// ------------------------------------------------------------------------------------------------
//                grokBuildNativeRequests.test.ts - Grok's prompts, questions and plan reviews for members
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId, type AgentRequest, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createGrokBuildAdapterHarness, GROK_BUILD_EDIT_OPTIONS, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done, drain, grokAnswers, select } from './support/grokBuildRequestTestSupport.js';
import { grokBuildConfigOption, readGrokBuildFixture, replayGrokBuildTurn, type GrokBuildPeerMessage, type GrokBuildPeerTurn, type GrokBuildRecordedStep } from '@agen-ai/provider-grok-build/testing';

type Recorded = { readonly turn: readonly GrokBuildRecordedStep[] };

test('a multiline deny label preserves the native rejection option and its exact reply', { timeout: 6_000 }, async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { async onPrompt(turn) {
    await turn.request('session/request_permission', {
      sessionId: GROK_BUILD_TEST_THREAD_ID,
      toolCall: { toolCallId: 'deny-multiline', title: 'Edit a file', kind: 'edit' },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject\nthis request', kind: 'reject_once' },
      ],
    });
    return done(turn);
  } } });
  t.after(harness.cleanup);
  const events = await drain(await harness.startTurn(grokBuildTurnCommand()), (request) => {
    assert.equal(request.requestKind, 'approval');
    assert.deepEqual(request.options.map(({ optionId, label, decision }) => [optionId, label, decision]), [
      ['allow-once', 'Allow once', 'approved'], ['reject-once', 'Reject\nthis request', 'denied'],
    ]);
    return select(request, 'reject-once');
  });
  assert.equal(events.at(-1)?.type, 'turn.completed');
  assert.deepEqual(grokAnswers(harness.peer.received), [{ outcome: { outcome: 'selected', optionId: 'reject-once' } }]);
});

function recorded(path: string, onPrompt?: (turn: GrokBuildPeerTurn, steps: readonly GrokBuildRecordedStep[]) => Promise<unknown>) {
  let workspace = '';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      onPrompt: (turn) => {
        const steps = readGrokBuildFixture<Recorded>(path, workspace).turn;
        return (onPrompt ?? replayGrokBuildTurn)(turn, steps) as never;
      },
    },
  });
  workspace = harness.workspaceRoot;
  return harness;
}

test('a shell prompt offers all four Grok options; Grok remembers always-allow and never-allow itself', async () => {
  const harness = recorded('v1.0.77/shell-permission-and-question.json');
  try {
    const events = await drain(await harness.startTurn(grokBuildTurnCommand()), (request) =>
      request.requestKind === 'approval' ? select(request, 'always-allow') : {
        requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
        answers: [{ fieldId: 'question-1' as never, kind: 'single_select', value: 'option-2' }],
      });
    const [approval, question] = events.flatMap((event) => event.type === 'request.opened' ? [event.payload.request] : []);
    assert.equal(approval?.requestKind, 'approval');
    if (approval?.requestKind !== 'approval') return;
    assert.equal(approval.subject.kind, 'command');
    assert.deepEqual(approval.options.map((option) => [option.optionId, option.decision, option.consequence.kind]), [
      ['always-allow', 'approved', 'provider_managed_remembrance'],
      ['allow-once', 'approved', 'scoped'],
      ['reject-once', 'denied', 'scoped'],
      ['reject-always', 'denied', 'provider_managed_remembrance'],
    ]);
    assert.deepEqual(question, {
      requestKind: 'elicitation',
      requestId: question?.requestId,
      prompt: 'Which color do you prefer?',
      fields: [{
        fieldId: 'question-1', label: 'Which color do you prefer?', required: true, sensitivity: 'ordinary', kind: 'single_select',
        options: [{ value: 'option-1', label: 'red', description: 'Prefer red' }, { value: 'option-2', label: 'blue', description: 'Prefer blue' }],
        allowOther: true,
      }],
    });
    assert.deepEqual(grokAnswers(harness.peer.received), [
      { outcome: { outcome: 'selected', optionId: 'always-allow' } },
      { outcome: 'accepted', answers: { 'Which color do you prefer?': ['blue'] } },
    ]);
  } finally {
    await harness.cleanup();
  }
});

test('a free-text answer to a Grok question reaches Grok as its Other answer with the member\'s note', async () => {
  const harness = recorded('v1.0.77/shell-permission-and-question.json');
  try {
    await drain(await harness.startTurn(grokBuildTurnCommand()), (request) =>
      request.requestKind === 'approval' ? select(request, 'allow-once') : {
        requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
        answers: [{ fieldId: 'question-1' as never, kind: 'single_select', other: 'green' }],
      });
    assert.deepEqual(grokAnswers(harness.peer.received)[1],
      { outcome: 'accepted', answers: { 'Which color do you prefer?': ['Other'] }, annotations: { 'Which color do you prefer?': { notes: 'green' } } });
  } finally {
    await harness.cleanup();
  }
});

test('exit_plan_mode proposes Grok\'s plan as an artifact and approval with Grok\'s three answers', async () => {
  const harness = recorded('v1.0.77/plan-mode.json');
  const planContent = readGrokBuildFixture<Recorded>('v1.0.77/plan-mode.json').turn.flatMap((step) =>
    'request' in step && step.request.method === '_x.ai/exit_plan_mode' ? [(step.request.params as { planContent: string }).planContent] : [])[0];
  try {
    const events = await drain(await harness.startTurn(grokBuildTurnCommand()), (request) =>
      request.requestKind === 'approval' ? select(request, 'approve') : null);
    const artifact = events.find((event) => (event.type as string) === 'artifact.candidate');
    assert.equal((artifact?.payload as { kind?: string })?.kind, 'plan');
    assert.equal(planContent, '- Create a file named `result.txt` in the workspace.\n- Write a short confirmation line into that file.\n');
    assert.equal((artifact?.payload as { body?: string })?.body, planContent);
    const proposed = events.find((event) => event.type === 'turn.plan.proposed');
    const request = events.flatMap((event) => event.type === 'request.opened' ? [event.payload.request] : [])[0];
    assert.ok(proposed && request?.requestKind === 'approval' && request.subject.kind === 'plan');
    if (proposed?.type !== 'turn.plan.proposed' || request?.requestKind !== 'approval' || request.subject.kind !== 'plan') return;
    assert.equal(request.subject.artifactId, proposed.payload.artifactId);
    assert.deepEqual(request.options.map((option) => [option.optionId, option.decision]),
      [['approve', 'approved'], ['request-changes', 'denied'], ['abandon', 'denied']]);
    assert.deepEqual(grokAnswers(harness.peer.received), [{ outcome: 'approved' }]);
  } finally {
    await harness.cleanup();
  }
});

test('a plan beyond the artifact limit is never offered, and Grok gets its own cancel', async () => {
  let answer: GrokBuildPeerMessage | null = null;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn) {
        const sessionId = (turn.prompt.params as { sessionId: string }).sessionId;
        answer = await Promise.race([
          turn.request('_x.ai/exit_plan_mode', { sessionId, toolCallId: 'call-plan', planContent: `# Plan\n\n${'- step\n'.repeat(12_000)}` }),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
        ]);
        return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
      },
    },
  });
  try {
    const events = await drain(await harness.startTurn(grokBuildTurnCommand()), () => null);
    assert.equal(events.some((event) => event.type === 'request.opened' || (event.type as string) === 'artifact.candidate'), false);
    assert.deepEqual((answer as GrokBuildPeerMessage | null)?.error, { code: -32_800, message: 'Request cancelled' });
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.cleanup();
  }
});

test('a subagent\'s prompt surfaces to the member once Grok reported the subagent', async () => {
  const harness = recorded('v1.0.77/subagent-permission.json');
  try {
    const events = await drain(await harness.startTurn(grokBuildTurnCommand()), (request) =>
      request.requestKind === 'approval' ? select(request, 'allow-once') : null);
    const prompts = events.flatMap((event) => event.type === 'request.opened' ? [event.payload.request.prompt] : []);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]!, /^A Grok subagent asks for permission/u);
    assert.deepEqual(grokAnswers(harness.peer.received), [
      { outcome: { outcome: 'selected', optionId: 'allow-once' } },
      { outcome: { outcome: 'selected', optionId: 'allow-once' } },
    ]);
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.cleanup();
  }
});

const permission = (toolCallId: string, requestingSessionId = GROK_BUILD_TEST_THREAD_ID) => ({
  sessionId: GROK_BUILD_TEST_THREAD_ID,
  toolCall: { toolCallId, kind: 'edit', title: `Edit ${toolCallId}`, _meta: { 'x.ai/requestingSessionId': requestingSessionId } },
  options: GROK_BUILD_EDIT_OPTIONS.map((option) => ({ ...option })),
});

test('concurrent Grok approvals open one at a time, including an unregistered origin', async () => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn) {
        const outside = turn.request('session/request_permission', permission('call-outside', 'unrelated-session'));
        const answers = await Promise.all([outside, turn.request('session/request_permission', permission('call-a')), turn.request('session/request_permission', permission('call-b'))]);
        assert.deepEqual(answers.map((answer) => answer.result), [
          { outcome: { outcome: 'selected', optionId: 'allow-once' } },
          { outcome: { outcome: 'selected', optionId: 'allow-once' } },
          { outcome: { outcome: 'selected', optionId: 'reject-once' } },
        ]);
        return done(turn);
      },
    },
  });
  try {
    let open = 0;
    const events = await drain(await harness.startTurn(grokBuildTurnCommand()), (request) => {
      open += 1;
      return request.requestKind === 'approval' ? select(request, open <= 2 ? 'allow-once' : 'reject-once') : null;
    });
    const origins = events.filter((event) => event.type === 'request.opened').map((event) => event.providerRefs?.conversationId);
    assert.deepEqual(origins, ['unrelated-session', GROK_BUILD_TEST_THREAD_ID, GROK_BUILD_TEST_THREAD_ID]);
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.cleanup();
  }
});

test('a request id a restarted Grok reuses opens as a new request and answers the new process', async () => {
  const firstOpened = Promise.withResolvers<void>();
  let prompts = 0;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    effectiveSettings: { models: [], permissionModes: ['default', 'auto'] },
    script: {
      sessionLoad: { configOptions: [grokBuildConfigOption('permission_mode', 'auto')] },
      async onPrompt(turn) {
        const reply = turn.request('session/request_permission', permission(`call-${turn.promptId}`));
        if (++prompts === 1) {
          await firstOpened.promise;
          turn.notify('$/cancel_request', { requestId: 1_000 });
          assert.deepEqual((await reply).result, { outcome: { outcome: 'cancelled' } });
          return done(turn);
        }
        const answer = await reply;
        assert.deepEqual(answer.result, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
        return done(turn);
      },
    },
  });
  try {
    const session = await harness.openSession();
    const allow = (request: AgentRequest) => select(request, 'allow-once');
    const first = await drain(session.startTurn(grokBuildTurnCommand()), () => { firstOpened.resolve(); return null; });
    assert.equal(session.configuration.kind, 'selectable');
    if (session.configuration.kind !== 'selectable') return;
    const selection = await session.configuration.applyConfigurationSelection({ selection: {
      key: 'permission_mode', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'auto' },
    } });
    assert.equal(selection.status, 'completed');
    const second = await drain(session.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId('5') }), allow);
    const opened = [...first, ...second].flatMap((event) => event.type === 'request.opened' ? [event] : []);
    assert.equal(harness.peer.launches.length, 2);
    assert.deepEqual(opened.map((event) => event.providerRefs?.requestId), ['number:1000', 'number:1000']);
    assert.notEqual(opened[0]!.payload.request.requestId, opened[1]!.payload.request.requestId);
    assert.equal(second.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.cleanup();
  }
});

test('a prompt Grok withdraws closes for the member, and interrupting a turn answers its open prompt with Grok\'s cancel', async () => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn) {
        const first = turn.request('session/request_permission', permission('call-withdrawn'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        turn.notify('$/cancel_request', { requestId: 1_000 });
        assert.deepEqual((await first).result, { outcome: { outcome: 'cancelled' } });
        const second = await turn.request('session/request_permission', permission('call-interrupted'));
        assert.deepEqual(second.result, { outcome: { outcome: 'cancelled' } });
        return { stopReason: 'cancelled', _meta: { promptId: turn.promptId } };
      },
      onCancel: () => undefined,
    },
  });
  try {
    const execution = await harness.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId('withdrawn-1') });
    const events: AgentEvent[] = [];
    for await (const output of execution.outputs as AsyncIterable<AgentProviderOutput>) {
      if (output.kind !== 'event') continue;
      events.push(output.event);
      if (output.event.type === 'request.opened' && events.filter((event) => event.type === 'request.opened').length === 2) {
        void harness.interruptTurn({ turnId: parseAgentTurnId('withdrawn-1'), reason: 'user_requested' });
      }
    }
    assert.deepEqual(events.flatMap((event) => event.type === 'request.unavailable' ? [event.payload.reason] : []), ['withdrawn', 'withdrawn']);
    assert.equal(harness.peer.received.filter((message) => message.method === 'session/cancel').length, 1);
  } finally {
    await harness.cleanup();
  }
});

test('a prompt Grok opens between turns waits for the member\'s next turn', async () => {
  let between: Promise<GrokBuildPeerMessage> | null = null;
  const firstPrompt = Promise.withResolvers<GrokBuildPeerTurn>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn) {
        if (between === null) {
          firstPrompt.resolve(turn);
          return done(turn);
        }
        assert.deepEqual((await between).result, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
        return done(turn);
      },
    },
  });
  try {
    const first = await drain(await harness.startTurn(grokBuildTurnCommand()), () => null);
    assert.equal(first.filter((event) => event.type === 'request.opened').length, 0);
    between = (await firstPrompt.promise).request('session/request_permission', permission('call-between'));
    const second = await drain(await harness.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId('5') }), (request) =>
      request.requestKind === 'approval' ? select(request, 'allow-once') : null);
    assert.equal(second.filter((event) => event.type === 'request.opened').length, 1);
  } finally {
    await harness.cleanup();
  }
});
