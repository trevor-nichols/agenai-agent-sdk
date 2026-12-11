// ------------------------------------------------------------------------------------------------
//                requestShapeToolApprovals.test.ts - Codex's MCP tool-call approvals, every choice it offers, answered in its own shape - Dependencies: requestShapeSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentApprovalOptionId, type AgentApprovalOption, type AgentApprovalRequest } from '@agen-ai/agent-protocol';

import type { CodexJsonObject, CodexJsonRpcId } from '../src/node/protocol.js';
import { requestShapeSession, wire, type NativeRequest, type OpenedTurn } from './support/requestShapeSession.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const CANCELED = Symbol('canceled');
type Session = Awaited<ReturnType<typeof requestShapeSession>>;

const PROMPT = 'Allow the tickets MCP server to run tool "create_ticket"?';
const toolApproval = (id: CodexJsonRpcId, meta: CodexJsonObject, schema: CodexJsonObject = { type: 'object', properties: {} }): NativeRequest => ({
  id, method: 'mcpServer/elicitation/request', params: {
    serverName: 'tickets', mode: 'form', message: PROMPT, requestedSchema: schema,
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'create_ticket', tool_title: 'Create ticket', tool_params: { title: 'Flaky test' }, ...meta },
  },
});

function approval(turn: OpenedTurn): AgentApprovalRequest {
  const request = turn.requests[0];
  assert.ok(request?.requestKind === 'approval');
  return request;
}

/** Option id, label, decision, and what it promises: `once`, or the remembrance Codex itself describes. */
const described = (options: readonly AgentApprovalOption[]) => options.map(({ optionId, label, decision, consequence }) =>
  [optionId, label, decision, consequence.kind === 'provider_managed_remembrance' ? consequence.explanation : consequence.persistence]);

async function decide(session: Session, turn: OpenedTurn, choice: string | typeof CANCELED): Promise<string> {
  const requestId = approval(turn).requestId;
  return wire(await session.answer(turn, choice === CANCELED
    ? { requestKind: 'approval', requestId, disposition: 'canceled' }
    : { requestKind: 'approval', requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId(choice) }));
}

const ALLOW = ['accept', 'Allow', 'approved', 'once'];
const CANCEL = ['cancel', 'Cancel', 'denied', 'once'];
/** Codex's client marks a cancel the person chose for a tool call. */
const USER_CANCEL = { action: 'cancel', _meta: { codex_approval_cancellation_reason: 'user' } };

// ------------------------------------------------------------------------------------------------
//                Every Choice Codex Offers
// ------------------------------------------------------------------------------------------------

test("an MCP tool-call approval offers Allow, the session and always choices Codex lists, and Cancel, each answered with Codex's own reply", async (t) => {
  const session = await requestShapeSession(t);
  const request = toolApproval('tool-approval', { persist: ['session', 'always'] });
  for (const [choice, result] of [
    ['accept', { action: 'accept' }],
    ['session', { action: 'accept', _meta: { persist: 'session' } }],
    ['always', { action: 'accept', _meta: { persist: 'always' } }],
    ['cancel', USER_CANCEL],
    [CANCELED, USER_CANCEL],
  ] as const) {
    const turn = await session.open([request]);
    const opened = approval(turn);
    assert.equal(opened.prompt, `tickets: ${PROMPT}`);
    assert.ok(opened.subject.kind === 'tool');
    assert.deepEqual([opened.subject.title, opened.subject.description], ['Create ticket', 'title: Flaky test']);
    const started = turn.events.find((event) => event.type === 'item.started');
    assert.ok(started?.type === 'item.started');
    assert.deepEqual([started.payload.itemId, started.payload.itemKind, started.payload.status, started.payload.title],
      [opened.subject.itemId, 'mcp_tool_call', 'pending', 'Create ticket']);
    assert.deepEqual(described(opened.options), [
      ALLOW,
      ['session', 'Allow for this session', 'approved', 'Run the tool and remember this choice for this session.'],
      ['always', 'Always allow', 'approved', 'Run the tool and remember this choice for future tool calls.'],
      CANCEL,
    ]);
    assert.equal(await decide(session, turn, choice), JSON.stringify({ id: 'tool-approval', result }));
    await session.settle(turn, ['tool-approval']);
  }
});

test('the remembered choices follow what each request offers: one, none, or one Codex defines later under its own name', async (t) => {
  const session = await requestShapeSession(t);
  const ids = (turn: OpenedTurn) => approval(turn).options.map(({ optionId }) => optionId);

  const sessionOnly = await session.open([toolApproval('session-only', { persist: 'session' })]);
  assert.deepEqual(ids(sessionOnly), ['accept', 'session', 'cancel']);
  assert.equal(await decide(session, sessionOnly, 'session'), '{"id":"session-only","result":{"action":"accept","_meta":{"persist":"session"}}}');
  await session.settle(sessionOnly, ['session-only']);

  const plain = await session.open([toolApproval(7, {})]);
  assert.deepEqual(ids(plain), ['accept', 'cancel']);
  assert.equal(await decide(session, plain, 'accept'), '{"id":7,"result":{"action":"accept"}}');
  await session.settle(plain, [7]);

  const later = await session.open([toolApproval('later', { persist: ['workspace', 'session'] })]);
  assert.deepEqual(described(approval(later).options), [
    ALLOW,
    ['workspace', 'Allow and remember: workspace', 'approved', 'Run the tool; Codex remembers this choice as: workspace'],
    ['session', 'Allow for this session', 'approved', 'Run the tool and remember this choice for this session.'],
    CANCEL,
  ]);
  assert.equal(await decide(session, later, 'workspace'), '{"id":"later","result":{"action":"accept","_meta":{"persist":"workspace"}}}');
  await session.settle(later, ['later']);
});

test('a remembered choice is offered as Codex wrote it, one of only spaces included, and Codex gets that exact value', async (t) => {
  const session = await requestShapeSession(t);
  const turn = await session.open([toolApproval('spaced', { persist: ['session', ' '] })]);
  const options = approval(turn).options;
  assert.deepEqual(options.map(({ label }) => label), ['Allow', 'Allow for this session', 'Allow and remember:', 'Cancel']);
  assert.equal(await decide(session, turn, options[2]!.optionId), '{"id":"spaced","result":{"action":"accept","_meta":{"persist":" "}}}');
  await session.settle(turn, ['spaced']);
});

test("a remembered choice's native identity supplies its wording without calling the display policy", async (t) => {
  const session = await requestShapeSession(t, { displayPolicy: (value) => value.replaceAll('hidden', '[REDACTED]') });
  const turn = await session.open([toolApproval('hidden', { persist: ['hiddenScope'] })]);
  assert.deepEqual(described(approval(turn).options), [
    ALLOW,
    ['hiddenScope', 'Allow and remember: hiddenScope', 'approved', 'Run the tool; Codex remembers this choice as: hiddenScope'],
    CANCEL,
  ]);
  assert.equal(await decide(session, turn, 'hiddenScope'), '{"id":"hidden","result":{"action":"accept","_meta":{"persist":"hiddenScope"}}}');
  await session.settle(turn, ['hidden']);
});

test("the approval shows the arguments Codex will call the tool with, a sensitive key's value hidden by the display policy", async (t) => {
  const session = await requestShapeSession(t, { displayPolicy: (value) => value });
  const turn = await session.open([toolApproval('arguments', {
    tool_params: { title: 'Flaky\ntest', priority: 2, api_key: 'synthetic-key', labels: { names: ['ci'], token: 'synthetic-token' } },
  })]);
  const { subject } = approval(turn);
  assert.ok(subject.kind === 'tool');
  assert.equal(subject.description, 'title: Flaky\ntest\npriority: 2\napi_key: [REDACTED]\nlabels: {"names":["ci"],"token":"[REDACTED]"}');
  assert.equal(await decide(session, turn, 'accept'), '{"id":"arguments","result":{"action":"accept"}}');
  await session.settle(turn, ['arguments']);
});

test("an MCP elicitation that is not a tool-call approval stays a question; a tool call's form is canceled as Codex's client cancels it", async (t) => {
  const session = await requestShapeSession(t);
  const suggestion = await session.open([toolApproval('suggestion', { codex_approval_kind: 'tool_suggestion', suggest_type: 'install' })]);
  const asked = suggestion.requests[0];
  assert.ok(asked?.requestKind === 'elicitation');
  assert.deepEqual(asked.fields.map((field) => field.kind === 'single_select' ? field.options.map(({ label }) => label) : field.kind),
    [['Continue', 'Cancel']]);
  assert.equal(wire(await session.answer(suggestion, { requestKind: 'elicitation', requestId: asked.requestId, disposition: 'canceled' })),
    '{"id":"suggestion","result":{"action":"cancel"}}');
  await session.settle(suggestion, ['suggestion']);

  const form = await session.open([toolApproval('form', {}, { type: 'object', required: ['reason'], properties: { reason: { type: 'string', title: 'Reason' } } })]);
  const fields = form.requests[0];
  assert.ok(fields?.requestKind === 'elicitation');
  assert.deepEqual(fields.fields.map(({ label, kind }) => [label, kind]), [['Reason', 'text']]);
  assert.equal(wire(await session.answer(form, { requestKind: 'elicitation', requestId: fields.requestId, disposition: 'canceled' })),
    JSON.stringify({ id: 'form', result: USER_CANCEL }));
  await session.settle(form, ['form']);
});

test("the approval's own item completes once Codex resolves the answered request", async (t) => {
  const session = await requestShapeSession(t);
  const turn = await session.open([toolApproval('tool-item', { persist: 'always' })]);
  const { subject } = approval(turn);
  assert.ok(subject.kind !== 'plan');
  assert.equal(await decide(session, turn, 'always'), '{"id":"tool-item","result":{"action":"accept","_meta":{"persist":"always"}}}');
  const closing = await session.settle(turn, ['tool-item']);
  assert.deepEqual(closing.flatMap((event) => event.type === 'item.completed' ? [[event.payload.itemId, event.payload.status]] : []),
    [[subject.itemId, 'completed']]);
});
