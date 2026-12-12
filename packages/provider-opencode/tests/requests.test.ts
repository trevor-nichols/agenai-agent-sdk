// ------------------------------------------------------------------------------------------------
//                requests.test.ts - OpenCode permissions and questions answered exactly and always
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent, AgentRequest, AgentRequestResolution } from '@agen-ai/agent-protocol';

import {
  createOpenCodeHarness,
  ofType,
  openCodeSyntheticTurn,
  openCodeTurn,
  OPENCODE_TEST_SESSION,
  runOpenCodeTurn,
  select,
  until,
  type OpenCodeHarness,
} from './support/harness.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';

const replies = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && /\/(permission|form)\//u.test(entry.path))
  .map((entry) => [entry.method, entry.path.replace(`/api/session/${OPENCODE_TEST_SESSION}/`, ''), entry.body]);

function answerQuestion(request: AgentRequest, choice: { label?: string; other?: string } | 'cancel'): AgentRequestResolution {
  assert.equal(request.requestKind, 'elicitation');
  if (request.requestKind !== 'elicitation') throw new Error('not a question');
  if (choice === 'cancel') return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' };
  const [field] = request.fields;
  assert.ok(field?.kind === 'single_select');
  const value = field.options.find((option) => option.label === choice.label)?.value;
  return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
    answers: [{ fieldId: field.fieldId, kind: 'single_select', ...(choice.other ? { other: choice.other } : { value: value! }) }] };
}

for (const [label, choice, expected] of [
  ['a listed choice', { label: 'Blue' }, ['POST', 'form/frm_1eeb2353f001np7tF7L30DI9S5/reply', { answer: { q0: 'Blue' } }]],
  ['its own answer', { other: 'Green' }, ['POST', 'form/frm_1eeb2353f001np7tF7L30DI9S5/reply', { answer: { q0: 'Green' } }]],
  ['cancel', 'cancel', ['DELETE', 'form/frm_1eeb2353f001np7tF7L30DI9S5', undefined]],
] as const) {
  test(`an OpenCode question reaches members as asked and returns ${label} under OpenCode's own key`, async () => {
    const harness = await createOpenCodeHarness({ events: ['todos-mcp-question-subagent'] });
    try {
      const session = await harness.createSession();
      const events = await runOpenCodeTurn(session, openCodeTurn('Plan, ask and delegate'), (request) =>
        request.requestKind === 'approval' ? select(request, 'once') : answerQuestion(request, choice));
      const question = ofType(events, 'request.opened').map((event) => event.payload.request).find((request) => request.requestKind === 'elicitation');
      assert.ok(question?.requestKind === 'elicitation');
      assert.deepEqual(question.fields.map(({ fieldId: _fieldId, ...field }) => field), [{
        kind: 'single_select', label: 'Color preference', description: 'Which color do you prefer?', required: false, sensitivity: 'ordinary',
        options: [{ value: 'choice-1', label: 'Red', description: 'Choose red.' }, { value: 'choice-2', label: 'Blue', description: 'Choose blue.' }],
        allowOther: true,
      }]);
      assert.deepEqual(replies(harness).filter(([, path]) => path.startsWith('form/')), [expected]);
      assert.equal(events.at(-1)?.type, 'turn.completed');
    } finally {
      await harness.dispose();
    }
  });
}

test('one OpenCode request is open at a time, a nested subagent asks too, and interrupt withdraws what OpenCode dropped', async () => {
  const harness = await createOpenCodeHarness({ events: ['nested-subagents-interrupt'] });
  try {
    const session = await harness.createSession();
    const execution = session.startTurn(openCodeTurn('Delegate to subagents', '1'));
    const order: string[] = [];
    const events: AgentEvent[] = [];
    const decisions = ['always', 'once'];
    let interrupted: Promise<unknown> | undefined;
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      events.push(output.event);
      if (output.event.type !== 'request.opened') continue;
      const request = output.event.payload.request;
      order.push(`opened:${request.requestKind === 'approval' ? request.prompt.split(' for ')[0] : '?'}`);
      if (decisions.length > 0) {
        const decision = decisions.shift()!;
        await execution.resolveRequest({ resolution: select(request, decision) });
        order.push(`answered:${decision}`);
      } else {
        assert.equal(session.interruption.kind, 'supported');
        if (session.interruption.kind === 'supported') {
          interrupted = Promise.resolve(session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested' }));
        }
      }
    }
    await interrupted;
    assert.deepEqual(order, ['opened:OpenCode asks', 'answered:always', 'opened:OpenCode asks', 'answered:once', 'opened:An OpenCode subagent asks']);
    const subagentAsk = ofType(events, 'request.opened').at(-1)!.payload.request;
    assert.ok(subagentAsk.requestKind === 'approval' && subagentAsk.prompt.startsWith('An OpenCode subagent asks for permission to use shell'));
    assert.deepEqual(ofType(events, 'request.unavailable').map((event) => [event.payload.requestId, event.payload.reason]),
      [[subagentAsk.requestId, 'withdrawn']]);
    const last = events.at(-1);
    assert.ok(last?.type === 'turn.completed' && last.payload.outcome === 'canceled');
    assert.deepEqual(replies(harness), [
      ['POST', 'permission/per_1eeb45a0e001ECk4nAygvQfqzF/reply', { decision: 'always' }],
      ['POST', 'permission/per_1eeb45a13001Li5lUAzcckUd1b/reply', { decision: 'once' }],
    ]);
    assert.ok(harness.requests().some((entry) => entry.path === `/api/session/${OPENCODE_TEST_SESSION}/interrupt`));
  } finally {
    await harness.dispose();
  }
});

function permissionAsk(index: number): OpenCodeRecordedEvent {
  return { event: { type: 'permission.asked', data: { id: `per_pending${String(index).padStart(4, '0')}`, sessionID: OPENCODE_TEST_SESSION,
    action: 'shell', resources: [`echo ${index}`], save: ['echo *'] } } };
}

test('every approval still pending at close receives OpenCode\'s own reject once', async () => {
  const asks = Array.from({ length: 66 }, (_, index) => permissionAsk(index + 1));
  const marker = { id: 'call_pending_mapped', sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_pending_mapped', name: 'read' };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    ...asks, { event: { type: 'session.tool.input.started', data: marker } },
  ]).slice(0, -1)] });
  try {
    const session = await harness.createSession();
    const execution = session.startTurn(openCodeTurn('Ask many times'));
    const opened: string[] = [];
    let mapped = false;
    const drained = (async () => {
      for await (const output of execution.outputs) {
        if (output.kind !== 'event') continue;
        if (output.event.type === 'request.opened') opened.push(String(output.event.providerRefs?.requestId));
        if (output.event.type === 'item.started' && output.event.providerRefs?.itemId === marker.id) mapped = true;
      }
    })().catch(() => undefined);
    await until(() => mapped, 'OpenCode’s queued requests to be mapped');
    assert.deepEqual(replies(harness), []);
    await session.close({ reason: 'other' });
    await drained;
    assert.deepEqual(opened, ['per_pending0001']);
    const answered = replies(harness).map(([, path, body]) => [path, body]).sort();
    assert.deepEqual(answered, asks.map(({ event }) => [`permission/${event.data.id}/reply`, { decision: 'reject' }]));
  } finally {
    await harness.dispose();
  }
});

test('a permission whose tool call OpenCode ended unanswered is withdrawn before the call\'s item ends', async () => {
  const call = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_ended_call', id: 'call_ended_unanswered' };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.tool.input.started', data: { ...call, name: 'shell' } } },
    { event: { type: 'session.tool.called', data: { ...call, input: { command: 'ls' } } } },
    { event: { type: 'permission.asked', data: { id: 'per_ended_unanswered', sessionID: OPENCODE_TEST_SESSION, action: 'shell', resources: ['ls'],
      save: [], source: { type: 'tool', messageID: call.assistantMessageID, id: call.id } } } },
    { event: { type: 'session.tool.failed', data: { ...call, error: { type: 'aborted' } } } },
  ])] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Run it'), () => 'skip');
    const order = events.flatMap((event) => event.type === 'request.unavailable' ? ['withdrawn']
      : event.type === 'item.completed' && event.payload.itemKind === 'command_execution' ? [event.payload.status] : []);
    assert.deepEqual(order, ['withdrawn', 'canceled']);
    assert.deepEqual(replies(harness), [], 'OpenCode ended the call itself, so nothing is answered');
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.dispose();
  }
});

test('every key OpenCode names round-trips byte for byte, including keys a plain object cannot carry by assignment', async () => {
  const keys = ['Ünï code/1', '__proto__', '', 'constructor', `k${'e'.repeat(300)}y`];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'form.created', data: { form: { id: 'frm_keys000001', sessionID: OPENCODE_TEST_SESSION, title: 'Questions', metadata: { kind: 'question' },
      fields: keys.map((key, index) => ({ key, title: `Proceed ${index + 1}?`, type: 'boolean' })) } } } },
    { gate: 'form:frm_keys000001', event: { type: 'form.replied', data: { id: 'frm_keys000001', sessionID: OPENCODE_TEST_SESSION } } },
  ])] });
  try {
    const session = await harness.createSession();
    const events = await runOpenCodeTurn(session, openCodeTurn('Ask'), (request) => {
      assert.ok(request.requestKind === 'elicitation');
      return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
        answers: request.fields.map((field) => ({ fieldId: field.fieldId, kind: 'boolean', value: true })) };
    });
    assert.equal(ofType(events, 'request.opened').length, 1);
    const [[method, path, body]] = replies(harness) as [[string, string, { answer: object }]];
    assert.deepEqual([method, path, Object.entries(body.answer)], ['POST', 'form/frm_keys000001/reply', keys.map((key) => [key, true])]);
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.dispose();
  }
});
