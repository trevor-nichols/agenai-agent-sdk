// ------------------------------------------------------------------------------------------------
//                requestFormsSuggestions.test.ts - Codex's tool suggestions and links, with exactly the answers its client offers - Dependencies: requestShapeSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentElicitationField, AgentRequestResolution } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject, CodexJsonValue } from '../src/node/protocol.js';
import { requestShapeSession, wire, type NativeRequest, type OpenedTurn } from './support/requestShapeSession.js';
import { isItemStarted, openedRequestIds, parentNote, parentTurn, SPAWN_CHILD } from './support/subagentTurn.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

type Session = Awaited<ReturnType<typeof requestShapeSession>>;

const CANCELED = Symbol('canceled');
const REASON = 'Plan and reference events from your calendar';
const INSTALL_URL = 'https://chatgpt.com/apps/google-calendar/connector_calendar';

/** The `_meta` Codex's `request_plugin_install` tool sends, which always offers `persist: "always"`. */
const SUGGESTION_META = {
  codex_approval_kind: 'tool_suggestion', persist: 'always', tool_type: 'connector', suggest_type: 'install',
  suggest_reason: REASON, tool_id: 'connector_calendar', tool_name: 'Google Calendar', install_url: INSTALL_URL,
};

const suggestion = (id: string, meta: CodexJsonObject): NativeRequest => ({
  id, method: 'mcpServer/elicitation/request',
  params: { serverName: 'codex_apps', mode: 'form', message: REASON, requestedSchema: { type: 'object', properties: {} }, _meta: meta },
});

const link = (id: string): NativeRequest => ({
  id, method: 'mcpServer/elicitation/request',
  params: { serverName: 'github', mode: 'url', elicitationId: 'oauth-1', message: 'Authorize GitHub access.', url: 'https://github.example/authorize' },
});

function action(turn: OpenedTurn): Extract<AgentElicitationField, { kind: 'single_select' }> {
  const request = turn.requests[0];
  assert.ok(request?.requestKind === 'elicitation');
  const [field, ...rest] = request.fields;
  assert.ok(field?.kind === 'single_select');
  assert.equal(rest.length, 0);
  return field;
}

const shown = (field: AgentElicitationField & { kind: 'single_select' }) =>
  [field.label, field.description ?? null, field.options.map(({ label, description }) => [label, description ?? null])];

/** Answers with the option labeled `choice`, or cancels the request; returns the reply Codex reads. */
async function decide(session: Session, turn: OpenedTurn, choice: string | typeof CANCELED): Promise<string> {
  const field = action(turn);
  const requestId = turn.requests[0]!.requestId;
  const resolution: AgentRequestResolution = choice === CANCELED
    ? { requestKind: 'elicitation', requestId, disposition: 'canceled' }
    : { requestKind: 'elicitation', requestId, disposition: 'answered', answers: [
      { fieldId: field.fieldId, kind: 'single_select', value: field.options.find(({ label }) => label === choice)!.value },
    ] };
  return wire(await session.answer(turn, resolution));
}

const reply = (id: string, result: CodexJsonValue) => JSON.stringify({ id, result });

// ------------------------------------------------------------------------------------------------
//                Tool Suggestions
// ------------------------------------------------------------------------------------------------

test("a tool suggestion offers what Codex's client offers, install and continue or decline, and no allow that remembers nothing", async (t) => {
  const session = await requestShapeSession(t);
  for (const [choice, result] of [
    ['Install and continue', { action: 'accept' }],
    ['Decline', { action: 'decline' }],
    [CANCELED, { action: 'decline' }],
  ] as const) {
    const turn = await session.open([suggestion('install', SUGGESTION_META)]);
    assert.deepEqual(shown(action(turn)), ['Google Calendar', INSTALL_URL, [
      ['Install and continue', 'Install this app in your browser, then continue.'],
      ['Decline', null],
    ]]);
    assert.equal(await decide(session, turn, choice), reply('install', result));
    await session.settle(turn, ['install']);
  }

  const enable = await session.open([suggestion('enable', { ...SUGGESTION_META, suggest_type: 'enable' })]);
  assert.deepEqual(action(enable).options.map(({ label }) => label), ['Enable and continue', 'Decline']);
  assert.equal(await decide(session, enable, 'Enable and continue'), reply('enable', { action: 'accept' }));
  await session.settle(enable, ['enable']);
});

test("a tool suggestion without an install link is continued or canceled, as Codex's client submits or dismisses it", async (t) => {
  const session = await requestShapeSession(t);
  const { install_url: _omitted, ...meta } = { ...SUGGESTION_META, tool_type: 'plugin' };
  for (const [choice, result] of [
    ['Continue', { action: 'accept', content: {} }],
    ['Cancel', { action: 'cancel' }],
    [CANCELED, { action: 'cancel' }],
  ] as const) {
    const turn = await session.open([suggestion('plugin', meta)]);
    assert.deepEqual(shown(action(turn)), ['Google Calendar', null, [
      ['Continue', 'Continue with this request.'],
      ['Cancel', 'Cancel this request.'],
    ]]);
    assert.equal(await decide(session, turn, choice), reply('plugin', result));
    await session.settle(turn, ['plugin']);
  }
});

test('a suggestion of a type the provider does not know, or spelled differently, still shows its tool and link with the same answers', async (t) => {
  const session = await requestShapeSession(t);
  const OPEN = ['Open and continue', 'Complete this in your browser, then continue.'];
  const INSTALL = ['Install and continue', 'Install this app in your browser, then continue.'];
  for (const [meta, accept] of [
    [{ ...SUGGESTION_META, suggest_type: 'upgrade' }, OPEN],
    [{ ...SUGGESTION_META, suggest_type: 'Install' }, OPEN],
    [{ ...SUGGESTION_META, tool_type: 'skill' }, INSTALL],
  ] as const) {
    const turn = await session.open([suggestion('typed', meta)]);
    assert.deepEqual(shown(action(turn)), ['Google Calendar', INSTALL_URL, [accept, ['Decline', null]]]);
    assert.equal(await decide(session, turn, accept[0]), reply('typed', { action: 'accept' }));
    await session.settle(turn, ['typed']);
  }

  const bare = await session.open([suggestion('bare', { codex_approval_kind: 'tool_suggestion', persist: ['always', 'session'] })]);
  assert.deepEqual(shown(action(bare)), ['Response', null, [['Continue', 'Continue with this request.'], ['Cancel', 'Cancel this request.']]]);
  assert.equal(await decide(session, bare, 'Continue'), reply('bare', { action: 'accept', content: {} }));
  await session.settle(bare, ['bare']);
});

// ------------------------------------------------------------------------------------------------
//                Cancels
// ------------------------------------------------------------------------------------------------

test("a person's cancel of a link declines it, as Codex's client does", async (t) => {
  const session = await requestShapeSession(t);
  const opened = await session.open([link('link')]);
  assert.deepEqual(shown(action(opened)), ['Response', 'https://github.example/authorize', [['Open and continue', null], ['Decline', null]]]);
  assert.equal(await decide(session, opened, CANCELED), reply('link', { action: 'decline' }));
  await session.settle(opened, ['link']);
});

test("a subagent's link and tool suggestion the parent turn leaves open get Codex's own cancel, never a person's decline", async (t) => {
  const child = ({ id, params }: NativeRequest): CodexAppServerInboundMessage =>
    ({ id, method: 'mcpServer/elicitation/request', params: { threadId: 'thread-child', turnId: 'turn-child', ...params } });
  const turn = await parentTurn(t, [
    SPAWN_CHILD, child(link('child-link')), child(suggestion('child-suggestion', SUGGESTION_META)), parentNote('turn-parent', 'parent-note'),
  ]);
  const first = await turn.readUntil(isItemStarted('parent-note'), "the parent's message after the subagent's prompts");
  assert.deepEqual(openedRequestIds(first), ['child-link']);
  turn.completeParent();
  await turn.read();
  assert.deepEqual(turn.answers(), [
    { id: 'child-link', result: { action: 'cancel' } },
    { id: 'child-suggestion', result: { action: 'cancel' } },
  ]);
});
