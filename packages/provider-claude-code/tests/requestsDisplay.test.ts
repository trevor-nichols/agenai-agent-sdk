// ------------------------------------------------------------------------------------------------
//                requestsDisplay.test.ts - How a prompt is shown never answers it, and every change is marked (D55)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent, AgentRequest } from '@agen-ai/agent-protocol';
import { loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { approve, runTestTurn } from './support/harness.js';
import { firedTimers, REPLAY_BOUND_MS, replayFixture } from './support/replay.js';
import { mutate, withFixture } from './support/requestsFixtures.js';

const REQUEST_ROLES = new Set(['request.prompt', 'request.subject', 'request.description', 'elicitation.question', 'elicitation.label',
  'elicitation.option', 'elicitation.description', 'plan.markdown']);
const POLICIES: Readonly<Record<string, (value: string) => unknown>> = {
  omits: () => undefined,
  mangles: (value) => ` ${value}${'§'.repeat(5_000)}\n`,
  'returns a non-string': () => 7,
};

const shape = (requests: readonly AgentRequest[]) => requests.map((request) => request.requestKind === 'approval'
  ? request.options.map((option) => option.optionId)
  : request.fields.map((field) => [field.fieldId, field.kind, ...('options' in field ? field.options.map((option) => option.value) : [])]));

const MARKS = new Set(['claude_code_request_display_altered', 'claude_code_request_display_generic']);

/**
 * Each request's display marks, read only from their structured context (the request id and the field path),
 * as the joined field paths; every mark must come before its request opens and its message carries no data.
 */
function warnings(events: readonly AgentEvent[]): Map<string, string> {
  const marked = new Map<string, string[]>();
  const opened = new Set<string>();
  for (const event of events) {
    if (event.type === 'request.opened') opened.add((event.payload as { request: AgentRequest }).request.requestId);
    const payload = event.payload as { code?: string; message?: string; context?: { component?: string; status?: string } };
    if (event.type !== 'runtime.warning' || !MARKS.has(payload.code ?? '')) continue;
    const { component, status } = payload.context ?? {};
    assert.ok(component && status, 'a display mark names its request and field as structured context');
    assert.equal(opened.has(component), false, 'a display mark comes before its request opens');
    assert.equal(payload.message!.includes(component), false, 'the mark\'s message is fixed text');
    marked.set(component, [...(marked.get(component) ?? []), status]);
  }
  return new Map([...marked].map(([requestId, fields]) => [requestId, fields.join(', ')]));
}

const eventsOf = (outputs: readonly unknown[]) => (outputs as { kind: string; event?: AgentEvent }[]).flatMap((output) => (output.event ? [output.event] : []));

/** Approvals allowed once, forms dismissed: enough for Claude's recorded turn to go on. */
const answerAll = (request: AgentRequest) => (request.requestKind === 'approval' ? approve('allow-once')(request)
  : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' } as never);

test('a Bash approval marks each omitted subject item field before it opens', { timeout: 20_000 }, async (t) => {
  const { sdk, session } = await withFixture(t, 'native-turn', {
    displayPolicy: (value, context) => context.field === 'commandSummary' || context.field === 'title' ? undefined : value,
  });
  const turn = await runTestTurn(session as never, 'Run it.', approve('allow-once'));
  const request = turn.requests.find((candidate) => candidate.requestKind === 'approval' && candidate.subject.kind === 'command');
  assert.ok(request?.requestKind === 'approval' && request.subject.kind === 'command');
  const { itemId } = request.subject;
  const index = turn.events.findIndex((event) => event.type === 'request.opened' && event.payload.request.requestId === request.requestId);
  const subject = turn.events.slice(0, index).find((event) => event.type === 'item.started' && event.payload.itemId === itemId);
  assert.ok(subject?.type === 'item.started' && subject.payload.itemKind === 'command_execution');
  assert.equal(subject.payload.details?.commandSummary, undefined);
  assert.equal(subject.payload.title, 'Claude Code tool');
  const fields = warnings(turn.events).get(request.requestId)?.split(', ') ?? [];
  assert.deepEqual(fields.filter((field) => field.startsWith('subject.item.')).sort(), ['subject.item.commandSummary', 'subject.item.title']);
  assert.equal((sdk.received.permissionReplies[0] as { behavior: string }).behavior, 'allow');
  await session.close({ reason: 'shutdown' });
});

test('a Bash prompt on a synthetic subject shows Claude\'s command, and marks each omitted subject item field before it opens', { timeout: 20_000 }, async (t) => {
  const unattributed = mutate('subagents', ({ events }) => {
    const call = events.find((event) => event.kind === 'can_use_tool')!;
    Object.assign(call.options, { toolUseID: 'toolu_unstreamed', agentID: 'unregistered-agent' });
  });
  for (const omitted of [false, true]) {
    const { session } = await withFixture(t, unattributed, omitted
      ? { displayPolicy: (value, context) => context.field === 'commandSummary' || context.field === 'title' ? undefined : value } : {});
    const turn = await runTestTurn(session as never, 'Review with subagents.', approve('allow-once'));
    const request = turn.requests.find((candidate) => candidate.requestKind === 'approval');
    assert.ok(request?.requestKind === 'approval' && request.subject.kind === 'command' && 'itemId' in request.subject);
    const { itemId } = request.subject;
    const index = turn.events.findIndex((event) => event.type === 'request.opened' && event.payload.request.requestId === request.requestId);
    const subject = turn.events.slice(0, index).find((event) => event.type === 'item.started' && event.payload.itemId === itemId);
    assert.ok(subject?.type === 'item.started' && subject.payload.itemKind === 'command_execution');
    assert.equal(subject.payload.details?.commandSummary, omitted ? undefined : 'sleep 20; touch bg-done.txt');
    assert.equal(subject.payload.title, omitted ? 'Claude Code tool' : 'Bash');
    const fields = warnings(turn.events).get(request.requestId)?.split(', ') ?? [];
    assert.deepEqual(fields.filter((field) => field.startsWith('subject.item.')).sort(), omitted ? ['subject.item.commandSummary', 'subject.item.title'] : []);
    await session.close({ reason: 'shutdown' });
  }
});

for (const name of ['native-turn', 'questions', 'mcp', 'plan-mode', 'user-dialog']) {
  test(`${name}: a display policy that omits, mangles or breaks every request field never answers Claude, and marks each request`, {
    timeout: REPLAY_BOUND_MS * (1 + Object.keys(POLICIES).length) }, async () => {
    const fixture = name !== 'user-dialog' ? loadClaudeCodeFixture(name) : mutate(name, ({ events }) => {
      events.find((event) => event.kind === 'user_dialog')!.request.payload.guidanceText = 'Set ANTHROPIC_DEFAULT_OPUS_MODEL to your Opus model ID.';
    });
    const baseline = await replayFixture(fixture);
    assert.deepEqual(firedTimers(baseline), []);
    assert.ok(baseline.requests.length > 0);
    const shownBy = new Map<string, readonly string[]>();
    for (const [label, policy] of Object.entries(POLICIES)) {
      const result = await replayFixture(fixture, { displayPolicy: (value, context) =>
        (context.kind === 'display' && REQUEST_ROLES.has(context.field) ? policy(value) as never : value) });
      assert.deepEqual(firedTimers(result), [], label);
      assert.deepEqual(result.errors, [], label);
      assert.deepEqual(shape(result.requests), shape(baseline.requests), `${label}: every option reaches the application`);
      assert.deepEqual(result.replies, baseline.replies, `${label}: Claude gets the application's answers, never a cancel`);
      const marked = warnings(eventsOf(result.outputs));
      const shown = (request: AgentRequest) => JSON.stringify({ ...request, requestId: undefined });
      result.requests.forEach((request, index) => {
        const fields = marked.get(request.requestId) ?? '';
        assert.equal(fields.includes('§'), false, `${label}: the marks name fields, never their content`);
        if (shown(request) === shown(baseline.requests[index]!)) return;
        assert.match(fields, /\b(prompt|subject\.|fields|options\[|artifact|request)/u, `${label}: ${request.requestId} names its altered fields`);
      });
      assert.ok(result.requests.some((request, index) => shown(request) !== shown(baseline.requests[index]!)), `${label}: the policy reached a request`);
      shownBy.set(label, result.requests.map(shown));
    }
    // A policy's non-string answer refuses the value exactly as an omission does: it is never published.
    assert.deepEqual(shownBy.get('returns a non-string'), shownBy.get('omits'));
  });
}

test('protocol bounds are marked: a question past 200 characters, choices past 100, fields past 16 and a plan past the artifact limit', { timeout: 30_000 }, async (t) => {
  const question = `Which ${'very '.repeat(60)}long option do you prefer?`;
  const asked = await withFixture(t, mutate('questions', ({ events }) => {
    events.find((event) => event.kind === 'can_use_tool')!.input.questions[0].question = question;
  }));
  const questions = await runTestTurn(asked.session as never, 'Ask me.', answerAll);
  const field = questions.requests[0]!.requestKind === 'elicitation' ? questions.requests[0]!.fields[0]! : undefined;
  assert.equal(field?.label.length, 200);
  assert.match(field?.description ?? '', /very long option do you prefer\?$/u);
  assert.match(warnings(questions.events).get(questions.requests[0]!.requestId)!, /fields\[0\]\.label/u);
  assert.equal(warnings(questions.events).get(questions.requests[0]!.requestId)!.includes('very'), false);
  await asked.session.close({ reason: 'shutdown' });

  const properties = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`p${index}`, index === 0
    ? { type: 'string', enum: Array.from({ length: 101 }, (__, choice) => `c${choice}`) } : { type: 'string' }]));
  const form = await withFixture(t, mutate('mcp', ({ events }) => {
    events.find((event) => event.kind === 'elicitation')!.request.requestedSchema = { type: 'object', properties };
  }));
  const formTurn = await runTestTurn(form.session as never, 'Use MCP.', answerAll);
  const elicitation = formTurn.requests.find((request) => request.requestKind === 'elicitation')!;
  assert.match(warnings(formTurn.events).get(elicitation.requestId)!, /fields\[0\]\.options.*\bfields\b/u);
  await form.session.close({ reason: 'shutdown' });

  const planned = await withFixture(t, mutate('plan-mode', ({ events }) => {
    events.find((event) => event.kind === 'can_use_tool')!.input.plan = `# Plan\n${'step\n'.repeat(20_000)}`;
  }));
  const planTurn = await runTestTurn(planned.session as never, 'Plan it.', (request) => request.requestKind === 'approval'
    ? approve(request.subject.kind === 'plan' ? 'no' : 'allow-once')(request) : undefined);
  const artifact = planTurn.outputs.find((output) => output.kind === 'artifact') as unknown as { candidate: { descriptor: { byteSize: number } } };
  assert.equal(artifact.candidate.descriptor.byteSize, 65_536);
  assert.equal(planTurn.requests[0]!.requestKind === 'approval' && planTurn.requests[0]!.subject.kind, 'plan');
  assert.match(warnings(planTurn.events).get(planTurn.requests[0]!.requestId)!, /artifact/u);
  await planned.session.close({ reason: 'shutdown' });
});

test('a native request id that cannot be part of a protocol id still opens, and Claude gets the answer', { timeout: 20_000 }, async (t) => {
  const { sdk, session } = await withFixture(t, mutate('native-turn', ({ events }) => {
    const options = events.find((event) => event.kind === 'can_use_tool')!.options;
    options.requestId = ` ${String(options.requestId)}\n`;
  }));
  const turn = await runTestTurn(session as never, 'Run it.', approve('allow-once'));
  assert.equal(turn.requests.length, 3);
  assert.equal((sdk.received.permissionReplies[0] as { behavior: string }).behavior, 'allow');
  await session.close({ reason: 'shutdown' });
});

test('an empty MCP form and a question prompt without questions open as confirmations, never answered for Claude', { timeout: 30_000 }, async (t) => {
  const form = await withFixture(t, mutate('mcp', ({ events }) => {
    events.find((event) => event.kind === 'elicitation')!.request.requestedSchema = { type: 'object', properties: {} };
  }));
  const confirm = (request: AgentRequest) => (request.requestKind === 'approval' ? approve('allow-once')(request) : {
    requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
    answers: [{ fieldId: request.fields[0]!.fieldId, kind: 'confirmation', confirmed: true }] } as never);
  await runTestTurn(form.session as never, 'Use MCP.', confirm);
  assert.deepEqual(form.sdk.received.elicitationReplies, [{ action: 'accept', content: {} }]);
  await form.session.close({ reason: 'shutdown' });

  const asked = await withFixture(t, mutate('questions', ({ events }) => { events.find((event) => event.kind === 'can_use_tool')!.input.questions = []; }));
  await runTestTurn(asked.session as never, 'Ask me.', confirm);
  const reply = asked.sdk.received.permissionReplies[0] as { behavior: string; updatedInput: { answers: unknown } };
  assert.deepEqual([reply.behavior, reply.updatedInput.answers], ['allow', {}]);
  await asked.session.close({ reason: 'shutdown' });
});

test('identifiers shown as labels and model ids never pass the display policy; titles do', { timeout: 30_000 }, async (t) => {
  const displayPolicy = (value: string, context: { kind: string }) => (context.kind === 'display' ? `«${value}»` : value);
  const form = await withFixture(t, mutate('mcp', ({ events }) => {
    events.find((event) => event.kind === 'elicitation')!.request.requestedSchema = { type: 'object', properties: {
      nickname: { type: 'string' }, size: { type: 'string', enum: ['s', 'm'] },
      color: { type: 'string', title: 'Color', enum: ['r'], enumNames: ['Red'] },
    } };
  }), { displayPolicy });
  const turn = await runTestTurn(form.session as never, 'Use MCP.', answerAll);
  const fields = turn.requests.find((request) => request.requestKind === 'elicitation')!;
  assert.deepEqual(fields.requestKind === 'elicitation' && fields.fields.map((field) => [field.fieldId, field.label,
    ...('options' in field ? field.options.map((option) => `${option.value}=${option.label}`) : [])]),
  [['field-1', 'nickname'], ['field-2', 'size', 's=s', 'm=m'], ['field-3', '«Color»', 'r=«Red»']]);
  await form.session.close({ reason: 'shutdown' });

  const dialog = await withFixture(t, 'user-dialog', { displayPolicy });
  const asked = await runTestTurn(dialog.session as never, 'Continue.', answerAll);
  const choice = asked.requests[0]!.requestKind === 'elicitation' ? asked.requests[0]!.fields[0]! : undefined;
  assert.deepEqual(choice && 'options' in choice && choice.options.map((option) => [option.value, option.description]),
    [['retry_fallback', 'claude-opus-4-8'], ['edit_prompt', 'claude-fable-5']]);
  await dialog.session.close({ reason: 'shutdown' });
});

test('however many prompts wait, each reaches the application and none is answered for Claude', { timeout: 30_000 }, async (t) => {
  const { sdk, session } = await withFixture(t, mutate('native-turn', ({ events }) => {
    const at = events.findIndex((event) => event.kind === 'can_use_tool');
    const call = events[at]!;
    events.splice(at, 0, ...Array.from({ length: 69 }, (_, copy) => ({ ...call, options: { ...call.options, requestId: `${String(call.options.requestId)}-${copy}` } })));
  }));
  const turn = await runTestTurn(session as never, 'Run it.', approve('allow-once'));
  assert.equal(turn.requests.length, 72);
  assert.deepEqual(new Set(sdk.received.permissionReplies.map((reply) => (reply as { behavior: string }).behavior)), new Set(['allow']));
  await session.close({ reason: 'shutdown' });
});
