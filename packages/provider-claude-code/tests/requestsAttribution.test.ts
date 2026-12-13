// ------------------------------------------------------------------------------------------------
//                requestsAttribution.test.ts - Prompt identity, synthetic subjects and display policy safety
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { approve, runTestTurn } from './support/harness.js';
import { eventsOf, mutate, withFixture } from './support/requestsFixtures.js';

const REQUEST = '00000000-0000-4000-8000-000000000105';

/** The recorded subagent prompt, asked for a tool use Claude never streamed by an agent the provider never saw. */
const unattributed = () => mutate('subagents', ({ events }) => {
  const call = events.find((event) => event.kind === 'can_use_tool')!;
  call.options.toolUseID = 'toolu_unstreamed';
  call.options.agentID = 'unregistered-agent';
});

/** The recorded subagent prompt delivered before the subagent's tool_use frame, as the real SDK can deliver it. */
const promptBeforeTool = () => mutate('subagents', ({ events }) => {
  const [call] = events.splice(events.findIndex((event) => event.kind === 'can_use_tool'), 1);
  const frame = events.findIndex((event) => event.kind === 'message' && JSON.stringify(event.message).includes(`"id":"${call!.options.toolUseID}"`));
  events.splice(frame, 0, call!);
});

type Payload = Record<string, any>;
const payload = (event: AgentEvent) => event.payload as Payload;
const subjectEvents = (events: readonly AgentEvent[], itemId: string) =>
  events.filter((event) => event.type.startsWith('item.') && payload(event).itemId === itemId);

test('a subagent\'s prompt opens on the subagent\'s own tool item, with Claude\'s identities and the subagent named', { timeout: 20_000 }, async (t) => {
  const { session } = await withFixture(t, 'subagents');
  const turn = await runTestTurn(session as never, 'Review with subagents.', approve('allow-once'));
  const opened = eventsOf(turn.events, 'request.opened');
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0]!.providerRefs, { requestId: REQUEST, itemId: 'toolu_fake0004', conversationId: 'claude-agent:ab3d091adbc02a5ea' });
  const subject = payload(opened[0]!).request.subject;
  assert.match(subject.description, /\nRequested by Claude Code subagent claude-task:ab3d091adbc02a5ea$/u);
  const started = subjectEvents(turn.events, subject.itemId).find((event) => event.type === 'item.started')!;
  assert.equal(payload(started).itemKind, 'command_execution');
  assert.equal(payload(started).details.commandSummary, 'sleep 20; touch bg-done.txt');
  assert.equal(started.providerRefs?.conversationId, opened[0]!.providerRefs?.conversationId);
  assert.equal(turn.events.indexOf(started) < turn.events.indexOf(opened[0]!), true, 'the subject is live when the request opens');
  await session.close({ reason: 'shutdown' });
});

test('a subagent\'s prompt that arrives before its tool_use frame waits for it and opens on the subagent\'s own tool item', { timeout: 20_000 }, async (t) => {
  // Once its prompt moves ahead, the double streams the rest of the recorded turn without awaiting the answer: only the subject is compared.
  const { session } = await withFixture(t, promptBeforeTool());
  const turn = await runTestTurn(session as never, 'Review with subagents.', approve('allow-once'));
  const opened = eventsOf(turn.events, 'request.opened');
  assert.equal(opened.length, 1);
  const started = subjectEvents(turn.events, payload(opened[0]!).request.subject.itemId).find((event) => event.type === 'item.started')!;
  assert.equal(payload(started).itemKind, 'command_execution');
  assert.equal(payload(started).details.commandSummary, 'sleep 20; touch bg-done.txt');
  assert.equal(turn.events.some((event) => String(payload(event).itemId).startsWith('claude-request-subject:')), false);
  await session.close({ reason: 'shutdown' });
});

test('an unattributable prompt opens on a synthetic subject with Claude\'s identities, live while referenced; a Bash subject shows Claude\'s command', { timeout: 20_000 }, async (t) => {
  const refs = { requestId: REQUEST, itemId: 'toolu_unstreamed', conversationId: 'claude-agent:unregistered-agent' };
  const { sdk, session } = await withFixture(t, unattributed());
  const turn = await runTestTurn(session as never, 'Review with subagents.', approve('allow-once'));
  const opened = eventsOf(turn.events, 'request.opened');
  assert.deepEqual(opened.map((event) => event.providerRefs), [refs]);
  const items = subjectEvents(turn.events, payload(opened[0]!).request.subject.itemId);
  assert.deepEqual(items.map((event) => [event.type, payload(event).status, event.providerRefs]),
    [['item.started', 'in_progress', refs], ['item.completed', 'completed', refs]]);
  assert.equal(payload(items[0]!).itemKind, 'command_execution');
  assert.deepEqual(payload(items[0]!).details, { commandSummary: 'sleep 20; touch bg-done.txt' });
  assert.match(payload(opened[0]!).request.subject.description, /\nRequested by Claude Code subagent claude-task:unregistered-agent$/u);
  const order = [items[0]!, opened[0]!, items[1]!].map((event) => turn.events.indexOf(event));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'the subject stays live while its request is open');
  assert.equal((sdk.received.permissionReplies[0] as { behavior: string }).behavior, 'allow');
  await session.close({ reason: 'shutdown' });
});

test('a display policy that omits tool names still opens every prompt with valid details', { timeout: 30_000 }, async (t) => {
  const displayPolicy = (value: string, context: { field: string }) => (context.field === 'toolName' ? undefined : value);
  const subagents = await withFixture(t, unattributed(), { displayPolicy });
  const turn = await runTestTurn(subagents.session as never, 'Review with subagents.', approve('allow-once'));
  const opened = eventsOf(turn.events, 'request.opened');
  assert.equal(opened.length, 1);
  const started = subjectEvents(turn.events, payload(opened[0]!).request.subject.itemId)[0]!;
  assert.deepEqual(payload(started).details, { commandSummary: 'sleep 20; touch bg-done.txt' });
  assert.equal(payload(opened[0]!).request.prompt, 'Claude Code asks for permission.');
  assert.equal((subagents.sdk.received.permissionReplies[0] as { behavior: string }).behavior, 'allow');
  await subagents.session.close({ reason: 'shutdown' });

  const mcp = await withFixture(t, 'mcp', { displayPolicy });
  const replayed = await runTestTurn(mcp.session as never, 'Use MCP.', (request) => request.requestKind === 'approval'
    ? approve('allow-once')(request)
    : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: [
      { fieldId: request.fields[0]!.fieldId, kind: 'text', value: 'Ada' }] } as never);
  assert.equal(replayed.requests.length, 4);
  assert.deepEqual(mcp.sdk.received.permissionReplies.map((reply) => (reply as { behavior: string }).behavior), ['allow', 'allow', 'allow']);
  assert.deepEqual(mcp.sdk.received.elicitationReplies, [{ action: 'accept', content: { name: 'Ada' } }]);
  await mcp.session.close({ reason: 'shutdown' });
});

test('approval text Claude sends with surrounding whitespace or past the label bound still opens, within the approval schema', { timeout: 20_000 }, async (t) => {
  const fixture = mutate('native-turn', ({ events }) => {
    const call = events.find((event) => event.kind === 'can_use_tool')!;
    call.options.title = '  Claude wants to run touch\n';
    call.options.displayName = `Bash ${'x'.repeat(150)}`;
    call.options.description = '\nCreate made-by-bash.txt file\n';
  });
  const { sdk, session } = await withFixture(t, fixture);
  const turn = await runTestTurn(session as never, 'Run it.', approve('allow-once'));
  const request = payload(eventsOf(turn.events, 'request.opened')[0]!).request;
  assert.equal(request.prompt, 'Claude wants to run touch');
  assert.equal(request.subject.title, `Bash ${'x'.repeat(115)}`);
  assert.match(request.subject.description, /^Create made-by-bash\.txt file\n/u);
  assert.equal((sdk.received.permissionReplies[0] as { behavior: string }).behavior, 'allow');
  await session.close({ reason: 'shutdown' });
});

test('the display policy is applied once to each raw value a prompt publishes', { timeout: 20_000 }, async (t) => {
  const produced: string[] = [];
  let calls = 0;
  const { session } = await withFixture(t, unattributed(), { displayPolicy: (value, context) => {
    if (context.kind !== 'display' || context.field !== 'toolName' || value !== 'Bash') return value;
    produced.push(`${value}⟨${(calls += 1)}⟩`);
    return produced.at(-1);
  } });
  const turn = await runTestTurn(session as never, 'Review with subagents.', approve('allow-once'));
  const published = JSON.stringify(turn.outputs);
  assert.ok(produced.length > 0);
  for (const value of produced) assert.ok(published.includes(value), `${value} was produced but never published`);
  const request = payload(eventsOf(turn.events, 'request.opened')[0]!).request;
  assert.deepEqual(produced, [/^Claude wants to use (.+)\.$/u.exec(request.prompt)?.[1]], 'one policy result per raw tool name');
  await session.close({ reason: 'shutdown' });
});

test('a remembered choice\'s enums, rule identities and paths never pass the display policy', { timeout: 20_000 }, async (t) => {
  const { session } = await withFixture(t, 'subagents', {
    displayPolicy: (value, context) => (context.kind === 'display' ? `«${value}»` : value),
  });
  const turn = await runTestTurn(session as never, 'Review with subagents.', approve('allow-once'));
  const request = payload(eventsOf(turn.events, 'request.opened')[0]!).request;
  const remembered = request.options.find((option: Payload) => option.optionId === 'allow-remember');
  assert.match(remembered.consequence.explanation, new RegExp([
    '^Claude Code will allow Bash\\(sleep 20; touch bg-done\\.txt\\), saved in this project\'s \\.claude/settings\\.local\\.json; ',
    'allow access to [^«»;]+ for the rest of this Claude Code session; ',
    'switch to acceptEdits mode for the rest of this Claude Code session\\.$',
  ].join(''), 'u'));
  assert.deepEqual(request.options.map((option: Payload) => option.optionId), ['allow-once', 'allow-remember', 'deny']);
  await session.close({ reason: 'shutdown' });
});
