// ------------------------------------------------------------------------------------------------
//                fittedProvenance.test.ts - Raw text equal to published text is still raw (checklist 6)
// ------------------------------------------------------------------------------------------------
// Fitted text is known by its type, carried from the fitter to publication, never by its content: a
// piece published correctly under D56 rule 2 (its run diverged) must not let a later raw native string
// with the same content pass as fitted. Through the provider, the piece is published first, then the
// same string arrives as Claude's own value in a tool result, a status notice, an MCP sign-in URL and a
// question, and each is settled as the raw value it is.

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent, AgentRequest } from '@agen-ai/agent-protocol';

import {
  claudeCodeCredentialText, claudeCodePublication, claudeCodePublished, createClaudeCodeCredentialGuard, withClaudeCodeCredentials,
} from '../src/node/credentials.js';
import { createClaudeCodeDisplayPolicy, displayText, withClaudeCodeDisplayPolicy } from '../src/node/displayText.js';
import { claudeCodeDeclaredSecret } from '../src/node/credentialVariables.js';
import { runTestTurn } from './support/harness.js';
import { mutate, withFixture } from './support/requestsFixtures.js';
import { PLACEHOLDER } from './support/routes.js';

const SECRET = 'test-value-0000-abcdefgh';
/** Three quarters of the secret: published as ordinary text where its run diverges, replaced where a value ends with it. */
const PIECE = SECRET.slice(0, 18);
const textOf = (value: unknown) => (typeof value === 'string' ? value : (value as { text?: string } | undefined)?.text);

test('a raw string equal to text the fitter published earlier is raw at the publication boundary: settled whole, never taken as fitted', () => {
  const reported: string[] = [];
  const guard = (createClaudeCodeCredentialGuard as (values: readonly string[], options?: unknown) => ReturnType<typeof createClaudeCodeCredentialGuard>)(
    [SECRET], { onUnfitted: (field: string) => reported.push(field) })!;
  // The piece is published correctly: a trimmed label drops the whitespace its run diverged into.
  const published = withClaudeCodeDisplayPolicy(createClaudeCodeDisplayPolicy(undefined, guard), () => displayText(`${PIECE} `, 'label'));
  assert.equal(textOf(published), PIECE);
  // Claude's own value with the same content, reaching the boundary without the fitter, ends with three quarters of the secret.
  assert.deepEqual(guard.replaceData({ label: PIECE }, 'published'), { label: PLACEHOLDER });
  assert.deepEqual(guard.replaceData({ title: PIECE, url: PIECE, message: PIECE }, 'published'), { title: PLACEHOLDER, url: PLACEHOLDER, message: PLACEHOLDER });
  // The boundary names each field where raw text reached it (a gap in construction), by name only.
  assert.deepEqual(reported, ['label', 'title', 'url', 'message']);
});

test('published output built before a value was learned is built again with it at the boundary, never re-judged', () => {
  const guard = createClaudeCodeCredentialGuard([], { always: true } as never)!;
  const built = withClaudeCodeCredentials(guard, () => claudeCodePublished(() => ({ message: claudeCodePublication<string>(claudeCodeCredentialText(`key ${SECRET} rejected`) as never) })));
  assert.deepEqual(guard.replaceData(built, 'published'), { message: `key ${SECRET} rejected` });
  guard.learn([claudeCodeDeclaredSecret(SECRET)]);
  assert.deepEqual(guard.replaceData(built, 'published'), { message: `key ${PLACEHOLDER} rejected` });
});

const SESSION = '00000000-0000-4000-8000-000000000004';
const pieceFrame = (session: string) => ({ kind: 'message', message: { type: 'assistant', uuid: '00000000-0000-4000-8000-0000000fa001', session_id: session,
  parent_tool_use_id: null, message: { id: 'msg_fitted_piece', role: 'assistant', content: [{ type: 'text', text: `${PIECE} is the piece.` }] } } });

const eventsOf = (events: readonly AgentEvent[]) => events.map((event) => JSON.stringify(event));
const answerAll = (request: AgentRequest) => (request.requestKind === 'approval'
  ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: request.options[0]!.optionId } as never
  : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' } as never);

test('after the piece is published, Claude\'s tool result, status notice and MCP sign-in URL with the same content are settled as raw', { timeout: 60_000 }, async (t) => {
  const fixture = mutate('mcp', ({ events }) => {
    const status = events.findIndex((event) => event.message?.subtype === 'status');
    events.splice(status + 1, 0, pieceFrame(SESSION), { kind: 'message', message: { type: 'auth_status', isAuthenticating: false, output: [],
      error: PIECE, uuid: '00000000-0000-4000-8000-0000000fa002', session_id: SESSION } });
    const result = events.find((event) => event.message?.message?.content?.[0]?.tool_use_id === 'toolu_fake0001')!;
    result.message.message.content[0].content = PIECE;
    result.message.tool_use_result = PIECE;
    const elicitation = events.find((event) => event.kind === 'elicitation')!;
    elicitation.request = { serverName: 'spike-echo', message: 'Sign in to continue.', mode: 'url', url: PIECE, elicitationId: 'fitted-sign-in' };
  });
  const { session } = await withFixture(t, fixture, { extraSecretValues: [SECRET] });
  const turn = await runTestTurn(session as never, 'Use MCP.', answerAll);
  await session.close({ reason: 'shutdown' });
  const events = turn.events as AgentEvent[];
  assert.equal(events.at(-1)?.type, 'turn.completed');
  // The piece itself is ordinary text where its run diverges.
  assert.ok(events.some((event) => event.type === 'content.delta' && event.payload.delta.includes(`${PIECE} is the piece.`)), 'the piece is published');
  const warning = events.find((event) => event.type === 'runtime.warning' && event.payload.code === 'claude_code_auth_status_error');
  assert.equal((warning?.payload as { message?: string } | undefined)?.message, PLACEHOLDER);
  const form = turn.requests.find((request) => request.requestKind === 'elicitation') as Extract<AgentRequest, { requestKind: 'elicitation' }> | undefined;
  assert.ok(form?.prompt.includes(PLACEHOLDER), 'the URL is settled as Claude\'s whole value');
  const item = events.find((event) => event.type === 'item.started' && event.providerRefs?.itemId === 'toolu_fake0001');
  const itemId = (item?.payload as { itemId?: string } | undefined)?.itemId;
  const output = events.flatMap((event) => event.type === 'content.delta' && event.payload.itemId === itemId ? [event.payload.delta] : []).join('');
  assert.ok(output.includes(PLACEHOLDER), `the tool result is settled: ${JSON.stringify(output)}`);
  // Nowhere but the piece's own text does the piece appear.
  const elsewhere = eventsOf(events).filter((entry) => entry.includes(PIECE) && !entry.includes(`${PIECE} is the piece.`));
  assert.deepEqual(elsewhere, []);
});

test('after the piece is published, a question whose text has the same content is settled as raw', { timeout: 60_000 }, async (t) => {
  const fixture = mutate('questions', ({ events }) => {
    const session = events.find((event) => event.message?.subtype === 'init')!.message.session_id as string;
    const init = events.findIndex((event) => event.message?.subtype === 'init');
    const ask = events.find((event) => event.kind === 'can_use_tool' && event.toolName === 'AskUserQuestion')!;
    ask.input.questions[0].question = PIECE;
    events.splice(init + 1, 0, pieceFrame(session));
  });
  const { session } = await withFixture(t, fixture, { extraSecretValues: [SECRET] });
  const turn = await runTestTurn(session as never, 'Ask me.', answerAll);
  await session.close({ reason: 'shutdown' });
  const events = turn.events as AgentEvent[];
  assert.ok(events.some((event) => event.type === 'content.delta' && event.payload.delta.includes(`${PIECE} is the piece.`)), 'the piece is published');
  const form = turn.requests.find((request) => request.requestKind === 'elicitation') as Extract<AgentRequest, { requestKind: 'elicitation' }>;
  assert.equal(form.fields[0]!.label, PLACEHOLDER);
  assert.deepEqual(eventsOf(events).filter((entry) => entry.includes(PIECE) && !entry.includes(`${PIECE} is the piece.`)), []);
});
