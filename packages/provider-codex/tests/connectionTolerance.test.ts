// ------------------------------------------------------------------------------------------------
//                connectionTolerance.test.ts - Every inbound JSON-RPC class Codex may add to is tolerated and the connection stays open - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
  parseAgentOperationId,
  parseAgentOperationInvocationId,
  parseAgentTurnId,
  type AgentEvent,
} from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage, CodexJsonRpcId } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readProviderOutputs, waitUntil } from './support/providerExecutionReader.js';

const THREAD = 'thread-tolerance';
/** codex-cli 0.167.2 stamps its notifications with `emittedAtMs`; `jsonrpc` is JSON-RPC's own member. */
const ENVELOPE = { jsonrpc: '2.0', emittedAtMs: 1_795_140_344_844 } as const;
const UNSUPPORTED = { code: -32601, message: 'The AgenAI Codex provider does not answer this Codex request.' };

const notification = (method: string, params: Record<string, unknown>) => ({ method, params }) as CodexAppServerInboundMessage;
const turnStarted = (turnId: string) => notification('turn/started', { threadId: THREAD, turn: { id: turnId, items: [], status: 'inProgress' } });
const delta = (turnId: string) => notification('item/agentMessage/delta', { threadId: THREAD, turnId, itemId: `message-${turnId}`, delta: 'The tests pass.' });
const turnCompleted = (turnId: string) => notification('turn/completed', { threadId: THREAD, turn: { id: turnId, items: [], status: 'completed' } });
const receipt = (id: CodexJsonRpcId, turnId: string) => ({ id, result: { turn: { id: turnId, items: [], status: 'inProgress' } } });
const compactionItem = (method: string) => notification(method, { threadId: THREAD, turnId: 'compact-turn', item: { id: 'compact-item', type: 'contextCompaction' } });

const UNMAPPED = notification('thread/prediction/updated', { threadId: THREAD, prediction: { text: 'Run the linter.' } });
const UNDECLARED = notification('thread/hologram/updated', { threadId: THREAD, hologram: { id: 'hologram-1' } });
const RESERVED = notification('$/cancelRequest', { id: 'agenai-codex-2' });
const PING = { id: 'codex-ping-1', method: '$/ping', params: {}, ...ENVELOPE } as CodexAppServerInboundMessage;
const RENDER = { id: 42, method: 'item/hologram/requestRender', params: { threadId: THREAD, itemId: 'hologram-1' } } as CodexAppServerInboundMessage;
/** Traffic of every inbound class Codex may extend, none of it addressed to the provider's own requests. */
const STRAY: readonly CodexAppServerInboundMessage[] = [UNMAPPED, UNDECLARED, RESERVED, PING, RENDER];
const STRAY_REPLIES = [{ id: 'codex-ping-1', error: UNSUPPORTED }, { id: 42, error: UNSUPPORTED }];
/** An answer to an id the provider never issued. */
const UNASKED = { id: 'codex-unasked-1', result: { thread: { id: THREAD } } } as CodexAppServerInboundMessage;
const UNEXPECTED_RESPONSE = ['lifecycle:process.error'];

interface ToleranceCase {
  readonly receipt?: (id: CodexJsonRpcId) => CodexAppServerInboundMessage;
  /** The first turn's content and completion wait for Codex's answer to a steer. */
  readonly awaitSteer?: boolean;
  /** Envelope members Codex adds to each of the first turn's own notifications. */
  readonly envelope?: Readonly<Record<string, unknown>>;
  readonly traffic?: readonly CodexAppServerInboundMessage[];
  /** Traffic during a compaction only, instead of `traffic`. */
  readonly compactionTraffic?: readonly CodexAppServerInboundMessage[];
  readonly replies?: readonly CodexAppServerOutboundMessage[];
  /** What the first turn publishes, when the traffic adds to it. */
  readonly published?: readonly (readonly string[])[];
}

const CASES: Readonly<Record<string, ToleranceCase>> = {
  'a turn/start receipt with extra envelope members': { receipt: (id) => ({ ...receipt(id, 'turn-1'), ...ENVELOPE }) as CodexAppServerInboundMessage },
  'a turn/start receipt carrying a null error member': { receipt: (id) => ({ ...receipt(id, 'turn-1'), error: null }) as unknown as CodexAppServerInboundMessage },
  'a turn/start receipt echoing its method': { receipt: (id) => ({ ...receipt(id, 'turn-1'), method: 'turn/start' }) as CodexAppServerInboundMessage },
  "the turn's own notifications with extra envelope members": { envelope: ENVELOPE },
  'a notification method this provider does not map': { traffic: [UNMAPPED] },
  'a notification method Codex 0.167.2 does not declare': { traffic: [UNDECLARED] },
  'a reserved $/ notification': { traffic: [RESERVED] },
  'a reserved $/ request with extra envelope members': { traffic: [PING], replies: STRAY_REPLIES.slice(0, 1) },
  'a request method this provider does not know, with a numeric id': { traffic: [RENDER], replies: STRAY_REPLIES.slice(1) },
  "a response to none of the provider's requests": {
    traffic: [UNASKED], published: [['turn.started'], UNEXPECTED_RESPONSE, ['content.delta', 'The tests pass.'], ['turn.completed']],
  },
};

const repliesSent = (codex: ScriptedCodexProcess) => codex.sentMessages.filter((message) => !('method' in message));
const summary = (event: AgentEvent) => event.type === 'content.delta' ? [event.type, event.payload.delta] : [event.type];
const published = (outputs: readonly (AgentProviderOutput | Error)[]) => outputs.flatMap((output) => {
  if (output instanceof Error) return [['failed', output.message]];
  if (output.kind === 'lifecycle') return [[`lifecycle:${output.lifecycle.type}`]];
  if (output.kind !== 'event' || output.event.type === 'usage.observed' || output.event.type === 'runtime.warning') return [];
  return [summary(output.event)];
});

/** What a turn published before ending, or within `budgetMs`; the caller asserts the exact list, so a stall fails it. */
async function publishedWithin(outputs: AsyncIterable<AgentProviderOutput>, budgetMs = 2_000) {
  const collected: (AgentProviderOutput | Error)[] = [];
  let ended = false;
  void (async () => { for await (const output of readProviderOutputs(outputs)) collected.push(output); })()
    .catch((error: unknown) => { collected.push(error instanceof Error ? error : new Error(String(error))); })
    .finally(() => { ended = true; });
  const giveUp = Date.now() + budgetMs;
  while (!ended && Date.now() < giveUp) await new Promise<void>(setImmediate);
  return published(collected);
}

/** Codex for one session: `opening` precedes the thread/start answer; each turn completes after `traffic`. */
function codexFor(toleranceCase: ToleranceCase, opening: readonly CodexAppServerInboundMessage[] = []): ScriptedCodexProcess {
  let turns = 0;
  return createScriptedCodexProcess([], (message, codex) => {
    if (!('method' in message) || !('id' in message)) return;
    if (message.method === 'initialize') codex.push({ id: message.id, result: { userAgent: 'codex_cli_rs/0.167.2' } });
    else if (message.method === 'config/read') codex.push({ id: message.id, result: { config: {} } });
    if (message.method === 'thread/start') for (const reply of [...opening, { id: message.id, result: { thread: { id: THREAD } } }]) codex.push(reply);
    if (message.method === 'thread/compact/start') {
      for (const reply of [{ id: message.id, result: {} }, turnStarted('compact-turn'), ...toleranceCase.compactionTraffic ?? toleranceCase.traffic ?? [],
        compactionItem('item/started'), compactionItem('item/completed'), turnCompleted('compact-turn')]) codex.push(reply);
    }
    if (message.method === 'turn/steer') for (const reply of [STEER_REFUSAL(message.id), delta('turn-1'), turnCompleted('turn-1')]) codex.push(reply);
    if (message.method !== 'turn/start') return;
    turns += 1;
    const turnId = `turn-${turns}`;
    const first = turns === 1;
    const own = (sent: CodexAppServerInboundMessage) => (first ? { ...sent, ...toleranceCase.envelope } : sent) as CodexAppServerInboundMessage;
    for (const reply of [
      first && toleranceCase.receipt ? toleranceCase.receipt(message.id) : receipt(message.id, turnId) as CodexAppServerInboundMessage,
      own(turnStarted(turnId)), ...(first ? toleranceCase.traffic ?? [] : []),
      ...(first && toleranceCase.awaitSteer ? [] : [own(delta(turnId)), own(turnCompleted(turnId))]),
    ]) codex.push(reply);
  });
}

const STEER_REFUSAL = (id: CodexJsonRpcId) => ({
  id, ...ENVELOPE,
  error: { code: -32602, message: 'expected turn does not match active turn', data: { expectedTurnId: 'turn-0' }, codexErrorInfo: 'badRequest' },
}) as CodexAppServerInboundMessage;

async function openSession(t: TestContext, codex: ScriptedCodexProcess) {
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  // A connection the provider lost may never close; the harness ends its process either way.
  t.after(() => Promise.race([session.close({ reason: 'other' }), new Promise<void>((resolve) => setTimeout(resolve, 1_000))]));
  return session;
}

const run = (session: AgentProviderSession, turnId: string) => publishedWithin(session.startTurn({
  turnId: parseAgentTurnId(turnId), interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }],
}).outputs);
const BASELINE = [['turn.started'], ['content.delta', 'The tests pass.'], ['turn.completed']];

// ------------------------------------------------------------------------------------------------
//                Every Operation Reading Codex
// ------------------------------------------------------------------------------------------------

test('every inbound message class Codex may extend leaves a turn its known content and the connection open', async (t) => {
  for (const [name, toleranceCase] of [['nothing extended', {}], ...Object.entries(CASES)] as const) {
    await t.test(name, async (child) => {
      const codex = codexFor(toleranceCase);
      const session = await openSession(child, codex);
      assert.deepEqual(await run(session, 'codex-tolerance-1'), toleranceCase.published ?? BASELINE);
      assert.deepEqual(repliesSent(codex), toleranceCase.replies ?? []);
      assert.deepEqual(await run(session, 'codex-tolerance-2'), BASELINE);
    });
  }
});

test('an error answer with extra members refuses only its own request, and the turn and the connection go on', async (t) => {
  const codex = codexFor({ awaitSteer: true });
  const session = await openSession(t, codex);
  const turnId = parseAgentTurnId('codex-tolerance-steered');
  const publication = publishedWithin(session.startTurn({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }] }).outputs);
  await waitUntil(() => codex.sentMessages.some((message) => 'method' in message && message.method === 'turn/start'), 'the turn to reach Codex');
  assert.ok(session.steering.kind === 'supported');
  assert.deepEqual(await session.steering.steerTurn({ turnId, parts: [{ type: 'text', text: 'Also run the linter.' }] }), {
    status: 'rejected',
    error: { code: 'codex_turn_steer_rejected', message: 'Codex rejected steering for the expected active turn.', category: 'unknown', recovery: { kind: 'unknown' } },
  });
  assert.deepEqual(await publication, BASELINE);
  assert.deepEqual(await run(session, 'codex-tolerance-after-steer'), BASELINE);
});

test('the same traffic while a session opens leaves the opening and its first turn intact', async (t) => {
  const codex = codexFor({}, STRAY);
  const session = await openSession(t, codex);
  assert.deepEqual(await run(session, 'codex-tolerance-opened'), BASELINE);
  assert.deepEqual(repliesSent(codex), STRAY_REPLIES);
});

const compactionInvocationId = parseAgentOperationInvocationId('codex-tolerance-compaction');
const compact = (session: AgentProviderSession) => {
  assert.ok(session.operations.kind === 'supported');
  return Promise.race([Promise.resolve(session.operations.invokeOperation({
    invocation: { invocationId: compactionInvocationId, operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('codex-tolerance-compaction'),
  })).catch((error: unknown) => ({ failed: error instanceof Error ? error.message : String(error) })),
  new Promise((resolve) => setTimeout(() => resolve('still compacting'), 2_000))]);
};

test('the same traffic during a compaction leaves it completed and the next turn intact', async (t) => {
  const codex = codexFor({ traffic: STRAY });
  const session = await openSession(t, codex);
  assert.deepEqual(await compact(session), { invocationId: compactionInvocationId, status: 'completed' });
  assert.deepEqual(repliesSent(codex), STRAY_REPLIES);
  assert.deepEqual(await run(session, 'codex-tolerance-after-compaction'), BASELINE);
});

test("a response to none of the provider's requests leaves a compaction completed, and the next turn reports it", async (t) => {
  const codex = codexFor({ compactionTraffic: [UNASKED] });
  const session = await openSession(t, codex);
  assert.deepEqual(await compact(session), { invocationId: compactionInvocationId, status: 'completed' });
  assert.deepEqual(await run(session, 'codex-tolerance-after-unasked'), [UNEXPECTED_RESPONSE, ...BASELINE]);
});
