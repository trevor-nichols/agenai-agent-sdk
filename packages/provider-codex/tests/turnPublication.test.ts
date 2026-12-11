// ------------------------------------------------------------------------------------------------
//                turnPublication.test.ts - Every way a Codex turn ends closes every item it opened - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentApprovalOptionId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { collectedWithin, providerOutputIterator, readEventsUntil, settleWithin, waitUntil } from './support/providerExecutionReader.js';

const THREAD = 'thread-publication';
const TURN = 'turn-publication';
const TURN_ID = parseAgentTurnId('codex-publication-turn');
const fields = { threadId: THREAD, turnId: TURN };

const turnStarted: CodexAppServerInboundMessage =
  { method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'inProgress' } } };
const commandStarted: CodexAppServerInboundMessage = { method: 'item/started', params: { ...fields, item: {
  id: 'command-1', type: 'commandExecution', command: 'pnpm test', cwd: '/workspace', status: 'inProgress', commandActions: [] } } };
const turnCompleted = (status: string): CodexAppServerInboundMessage =>
  ({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status, error: null } } });
/** A review item without a review: the provider cannot map it, so the turn fails. */
const unmappable: CodexAppServerInboundMessage =
  { method: 'item/started', params: { ...fields, item: { id: 'review-1', type: 'enteredReviewMode', review: '' } } };
const permissionsRequest: CodexAppServerInboundMessage = { id: 'permissions-request', method: 'item/permissions/requestApproval', params: {
  ...fields, itemId: 'permissions-1', startedAtMs: 1, cwd: '/workspace', permissions: { network: { enabled: true } } } };

async function openSession(t: TestContext, beforeReply: readonly CodexAppServerInboundMessage[] = [turnStarted]) {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: THREAD } } },
    ...beforeReply,
    { id: 'agenai-codex-5', result: { turn: { id: TURN, items: [], status: 'inProgress' } } },
  ] as CodexAppServerInboundMessage[]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  return { codex, session };
}

/** Reads every event through the end of the outputs or their failure, each step bounded. */
async function drain(outputs: AsyncIterable<import('@agen-ai/agent-runtime').AgentProviderOutput>) {
  const iterator = providerOutputIterator(outputs);
  const events: AgentEvent[] = [];
  try {
    for (;;) {
      const next = await settleWithin(iterator.next(), `the next output after ${JSON.stringify(events.map(({ type }) => type))}`);
      if (next.done) return { events };
      if (next.value.kind === 'event' && next.value.event.type !== 'usage.observed') events.push(next.value.event);
    }
  } catch (error) {
    return { events, error };
  }
}

/** Codex's ids of the items still open after the events: started or updated without a terminal. */
function openItems(events: readonly AgentEvent[]): string[] {
  const open = new Map<string, string>();
  for (const event of events) {
    if (event.type !== 'item.started' && event.type !== 'item.updated' && event.type !== 'item.completed') continue;
    const { itemId, status } = event.payload;
    if (event.type === 'item.completed' || ['completed', 'failed', 'canceled'].includes(status)) open.delete(itemId);
    else open.set(itemId, event.providerRefs?.itemId ?? itemId);
  }
  return [...open.values()];
}

const closures = (events: readonly AgentEvent[]) =>
  events.flatMap((event) => event.type === 'item.completed' ? [[event.providerRefs?.itemId, event.payload.status]] : []);

async function waitForSent(codex: ScriptedCodexProcess, method: string) {
  await waitUntil(() => codex.sentMessages.some((message) => 'method' in message && message.method === method), `Codex to receive ${method}`);
  const sent = codex.sentMessages.find((message) => 'method' in message && message.method === method);
  return sent && 'id' in sent ? sent.id : undefined;
}

const receivedBy = (codex: ScriptedCodexProcess, method: string, budgetMs: number) =>
  collectedWithin(() => codex.sentMessages.filter((message) => 'method' in message && message.method === method), budgetMs);

// ------------------------------------------------------------------------------------------------
//                Exit Paths
// ------------------------------------------------------------------------------------------------

type ExitPath = (codex: ScriptedCodexProcess, session: AgentProviderSession, cancel: AbortController) => Promise<void>;

/** Each path leaves the turn while Codex's command item is still running. */
const EXIT_PATHS: readonly (readonly [string, ExitPath, string, RegExp | null])[] = [
  ['terminal', async (codex) => codex.push(turnCompleted('completed')), 'failed', null],
  ['interrupt', async (codex, session) => {
    assert.ok(session.interruption.kind === 'supported');
    const interruption = session.interruption.interruptTurn({ turnId: TURN_ID, reason: 'user_requested' });
    codex.push({ id: (await waitForSent(codex, 'turn/interrupt'))!, result: {} });
    assert.equal((await interruption).status, 'accepted');
    codex.push(turnCompleted('interrupted'));
  }, 'canceled', null],
  ['transport failure', async (codex) => codex.exit(1), 'failed', /exit|closed/u],
  ['mapping failure', async (codex) => codex.push(unmappable), 'failed', /outside its recorded shape/u],
];

test('every way a Codex turn ends closes the items Codex left open, none of them as completed', async (t) => {
  for (const [name, exit, status, failure] of EXIT_PATHS) {
    await t.test(name, async (child) => {
      const { codex, session } = await openSession(child);
      codex.push(commandStarted);
      const cancel = new AbortController();
      const execution = session.startTurn({
        turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }], signal: cancel.signal,
      });
      await readEventsUntil(execution.outputs, (event) => event.type === 'item.started', 'the command to start');
      const draining = drain(execution.outputs);
      await exit(codex, session, cancel);
      const { events, error } = await draining;
      assert.deepEqual(openItems(events), []);
      assert.deepEqual(closures(events), [['command-1', status]]);
      if (failure) assert.match(String(error), failure);
      else assert.equal(events.at(-1)?.type, 'turn.completed');
    });
  }
});

test("a canceled or closed turn's outputs end at the runtime, and Codex's turn still ends: interrupted, or with its process", async (t) => {
  for (const name of ['cancel', 'close'] as const) {
    await t.test(name, async (child) => {
      const { codex, session } = await openSession(child);
      codex.push(commandStarted);
      const cancel = new AbortController();
      const execution = session.startTurn({
        turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }], signal: cancel.signal,
      });
      await readEventsUntil(execution.outputs, (event) => event.type === 'item.started', 'the command to start');
      const draining = drain(execution.outputs);
      if (name === 'cancel') cancel.abort('user_canceled');
      const closing = name === 'close' ? session.close({ reason: 'other' }) : undefined;
      const { events, error } = await draining;
      assert.deepEqual([events, String(error)], [[], `AbortError: ${name === 'cancel'
        ? 'The agent operation was aborted.' : 'The provider session was closed.'}`]);
      if (name === 'cancel') {
        assert.deepEqual(await receivedBy(codex, 'turn/interrupt', 2_000),
          [{ id: 'agenai-codex-6', method: 'turn/interrupt', params: { threadId: THREAD, turnId: TURN } }]);
      } else {
        await settleWithin(closing, 'the session to close');
        assert.equal(codex.killed(), true);
      }
    });
  }
});

test('valid events Codex sent before the turn/start reply are published, in order, ahead of a mapping failure', async (t) => {
  const { session } = await openSession(t, [turnStarted, commandStarted, unmappable]);
  const execution = session.startTurn({ turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }] });
  const { events, error } = await drain(execution.outputs);
  assert.deepEqual(events.map(({ type }) => type), ['turn.started', 'item.started', 'item.completed']);
  assert.deepEqual(closures(events), [['command-1', 'failed']]);
  assert.match(String(error), /outside its recorded shape/u);
});

// ------------------------------------------------------------------------------------------------
//                Request Items
// ------------------------------------------------------------------------------------------------

/** How the request ends: answered by the member, then resolved by Codex before the turn ends, and the item's terminal. */
const REQUEST_ENDINGS = [
  ['withdrawn by Codex', false, true, 'canceled'],
  ['answered, then resolved by Codex', true, true, 'completed'],
  ['answered, and the turn ends before Codex resolves it', true, false, 'completed'],
] as const;

test("a permissions request's item closes with its request: canceled when Codex withdraws it, completed when answered", async (t) => {
  for (const [name, answered, resolved, status] of REQUEST_ENDINGS) {
    await t.test(name, async (child) => {
      const { codex, session } = await openSession(child, [turnStarted, permissionsRequest]);
      const execution = session.startTurn({ turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Fetch.' }] });
      const waiting = await readEventsUntil(execution.outputs,
        (event) => event.type === 'turn.state_changed' && event.payload.state === 'waiting_for_request', 'the permissions request');
      const opened = waiting.find((event) => event.type === 'request.opened');
      assert.ok(opened?.type === 'request.opened' && opened.payload.request.requestKind === 'approval');
      assert.deepEqual(openItems(waiting), ['permissions-1']);
      if (answered) {
        assert.deepEqual(await execution.resolveRequest({ resolution: { requestKind: 'approval', requestId: opened.payload.request.requestId,
          disposition: 'selected', optionId: parseAgentApprovalOptionId('turn') } }), { status: 'delivered' });
      }
      if (resolved) codex.push({ method: 'serverRequest/resolved', params: { threadId: THREAD, requestId: 'permissions-request' } });
      codex.push(turnCompleted('completed'));
      const { events, error } = await drain(execution.outputs);
      assert.equal(error, undefined);
      assert.deepEqual(closures(events), [['permissions-1', status]]);
      assert.equal(events.at(-1)?.type, 'turn.completed');
    });
  }
});
