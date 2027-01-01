// ------------------------------------------------------------------------------------------------
//                requestEligibility.test.ts - A reply reaches Codex only while Codex holds the request, however fast the turn is read - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentApprovalOptionId, parseAgentTurnId, type AgentEvent, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage, CodexJsonRpcId } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readEventsUntil, settleWithin } from './support/providerExecutionReader.js';

const THREAD = 'thread-eligibility';
const TURN = 'turn-eligibility';
const turnFields = { threadId: THREAD, turnId: TURN };

/** Every kind of Codex request a member answers, in the shapes the installed Codex (0.167.2) sends. */
const REQUESTS: readonly (readonly [string, CodexAppServerInboundMessage, AgentRequestResolution['disposition']])[] = [
  ['command approval', { id: 'native-request', method: 'item/commandExecution/requestApproval', params: {
    ...turnFields, itemId: 'command-1', startedAtMs: 1, command: 'pnpm test', availableDecisions: ['accept', 'decline', 'cancel'] } }, 'selected'],
  ['file-change approval', { id: 'native-request', method: 'item/fileChange/requestApproval', params: {
    ...turnFields, itemId: 'change-1', startedAtMs: 1, reason: 'Update the parser.' } }, 'selected'],
  ['permissions approval', { id: 'native-request', method: 'item/permissions/requestApproval', params: {
    ...turnFields, itemId: 'permissions-1', startedAtMs: 1, cwd: '/workspace', permissions: { network: { enabled: true } } } }, 'selected'],
  ['question', { id: 'native-request', method: 'item/tool/requestUserInput', params: {
    ...turnFields, itemId: 'question-1', isBlocking: true, questions: [{ id: 'scope', header: 'Scope', question: 'Which package?',
      isOther: false, isSecret: false, options: [{ label: 'parser', description: 'The parser package.' }] }] } }, 'canceled'],
  ['MCP elicitation', { id: 'native-request', method: 'mcpServer/elicitation/request', params: {
    ...turnFields, serverName: 'tickets', mode: 'form', message: 'Create the ticket?',
    requestedSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string' } } } } }, 'canceled'],
];

const resolvedNotification = (requestId: CodexJsonRpcId): CodexAppServerInboundMessage =>
  ({ method: 'serverRequest/resolved', params: { threadId: THREAD, requestId } });
const turnCompleted: CodexAppServerInboundMessage =
  { method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'completed' } } };
const RETIREMENTS = [
  ['serverRequest/resolved', resolvedNotification('native-request')],
  ['turn/completed', turnCompleted],
] as const;

const replies = (codex: ScriptedCodexProcess) =>
  codex.sentMessages.filter((message): message is Extract<CodexAppServerOutboundMessage, { id: CodexJsonRpcId }> =>
    !('method' in message) && 'id' in message);
const isPause = (event: AgentEvent) => event.type === 'turn.state_changed' && event.payload.state === 'waiting_for_request';
const isOpened = (event: AgentEvent): event is Extract<AgentEvent, { type: 'request.opened' }> => event.type === 'request.opened';
/** Stdout written by the scripted Codex reaches the provider's reader within a few event-loop turns. */
const ingested = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

/** An approval gets `optionId`, else the first option Codex offered; other requests get `disposition`. */
function resolutionFor(event: Extract<AgentEvent, { type: 'request.opened' }>, disposition: string, optionId?: string) {
  const request = event.payload.request;
  const { requestId, requestKind } = request;
  return { resolution: (requestKind === 'approval'
    ? { requestKind, requestId, disposition: 'selected', optionId: optionId ? parseAgentApprovalOptionId(optionId) : request.options[0]!.optionId }
    : { requestKind, requestId, disposition }) as AgentRequestResolution };
}

/** A turn whose reader stopped at the request: nothing reads its outputs until the test does. */
async function pausedAtRequest(t: TestContext, requests: readonly CodexAppServerInboundMessage[], hold?: () => Promise<void> | undefined) {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: THREAD } } },
    { id: 'agenai-codex-5', result: { turn: { id: TURN, items: [], status: 'inProgress' } } },
    { method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'inProgress' } } },
    ...requests,
  ] as CodexAppServerInboundMessage[], (message) => (hold && !('method' in message) ? hold() : undefined));
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const execution: AgentProviderTurnExecution = session.startTurn({
    turnId: parseAgentTurnId('codex-eligibility-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }],
  });
  const opened = (await readEventsUntil(execution.outputs, isPause, 'the turn to wait for the request')).filter(isOpened);
  assert.equal(opened.length, 1);
  return { codex, execution, opened: opened[0]! };
}

const UNAVAILABLE = {
  status: 'rejected', requestState: 'unavailable',
  error: { code: 'codex_request_unavailable', message: 'Codex no longer holds this request open.', category: 'invalid_request', recovery: { kind: 'none' } },
};
const RETIRED_DURING_WRITE = {
  status: 'delivery_uncertain',
  error: { code: 'codex_request_delivery_uncertain', message: 'Codex resolved or withdrew the request before the reply was written.',
    category: 'unknown', recovery: { kind: 'unknown' } },
};

// ------------------------------------------------------------------------------------------------
//                Retired Before The Answer
// ------------------------------------------------------------------------------------------------

test('with the reader paused, an answer to any request Codex already retired is refused before anything is written', async (t) => {
  for (const [kind, request, disposition] of REQUESTS) {
    for (const [retirement, message] of RETIREMENTS) {
      await t.test(`${kind}, ${retirement}`, async (child) => {
        const { codex, execution, opened } = await pausedAtRequest(child, [request]);
        codex.push(message);
        await ingested();
        assert.deepEqual(await execution.resolveRequest(resolutionFor(opened, disposition)), UNAVAILABLE);
        assert.deepEqual(replies(codex), []);
      });
    }
  }
});

const queued: CodexAppServerInboundMessage = { id: 'queued-request', method: 'item/fileChange/requestApproval', params: {
  ...turnFields, itemId: 'change-queued', startedAtMs: 2, reason: 'Update the lexer.' } };

test("with the reader paused, the provider's own cancels for the open and the waiting request are not written once the turn's end retired them", async (t) => {
  for (const [kind, request] of REQUESTS) {
    await t.test(kind, async (child) => {
      const { codex, execution, opened } = await pausedAtRequest(child, [request, queued]);
      codex.push(turnCompleted);
      const rest = await readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the turn to complete');
      assert.deepEqual(rest.flatMap((event) => event.type === 'request.unavailable' ? [event.payload] : []),
        [{ requestId: opened.payload.request.requestId, reason: 'withdrawn' }]);
      assert.deepEqual(replies(codex), []);
    });
  }
});

test("with the reader paused, Codex's own callbacks are answered as they arrive", async (t) => {
  const { codex } = await pausedAtRequest(t, [REQUESTS[0]![1]]);
  const before = Math.floor(Date.now() / 1_000);
  codex.push({ id: 'clock', method: 'currentTime/read', params: {} });
  codex.push({ id: 'tool', method: 'item/tool/call', params: { ...turnFields, callId: 'call-1', tool: 'lookup', arguments: {} } });
  codex.push({ id: 'attestation', method: 'attestation/generate', params: {} });
  await ingested();
  const time = (replies(codex)[0] as { result?: { currentTimeAt?: number } } | undefined)?.result?.currentTimeAt ?? 0;
  assert.ok(time >= before && time <= Math.floor(Date.now() / 1_000));
  assert.deepEqual(replies(codex), [
    { id: 'clock', result: { currentTimeAt: time } },
    { id: 'tool', result: {
      contentItems: [{ type: 'inputText', text: 'No client handler is registered for this dynamic tool in this session.' }], success: false } },
    { id: 'attestation', error: { code: -32601, message: 'The AgenAI Codex provider does not answer this Codex request.' } },
  ]);
});

test('ordinary sessions preserve approvals for a remote executor', async t => {
  const { codex, execution, opened } = await pausedAtRequest(t, [
    { method: 'thread/environment/connected', params: { threadId: THREAD, environmentId: 'remote-executor' } },
    { id: 'native-request', method: 'item/commandExecution/requestApproval', params: {
      ...turnFields, environmentId: 'remote-executor', itemId: 'cmd', startedAtMs: 1, command: 'pwd',
      availableDecisions: ['accept', 'decline'],
    } },
  ]);
  assert.deepEqual(await execution.resolveRequest(resolutionFor(opened, 'selected', 'accept')), { status: 'delivered' });
  assert.deepEqual(replies(codex), [{ id: 'native-request', result: { decision: 'accept' } }]);
});

test('with the reader paused, an answer to a request Codex still holds is delivered as soon as it is written', async (t) => {
  for (const [kind, request, disposition] of REQUESTS) {
    await t.test(kind, async (child) => {
      const { codex, execution, opened } = await pausedAtRequest(child, [request]);
      assert.deepEqual(await execution.resolveRequest(resolutionFor(opened, disposition)), { status: 'delivered' });
      assert.deepEqual(replies(codex).map(({ id }) => id), ['native-request']);
    });
  }
});

// ------------------------------------------------------------------------------------------------
//                Retired While The Reply Is Written
// ------------------------------------------------------------------------------------------------

/** Waits until `receipt` settles or a reply reaches Codex, whichever comes first. */
async function receiptOrWrite(receipt: Promise<unknown>, codex: ScriptedCodexProcess) {
  let settled = false;
  const written = (async () => { while (!settled && replies(codex).length === 0) await new Promise<void>(setImmediate); })();
  try {
    await settleWithin(Promise.race([receipt, written]), 'the reply write or its receipt');
  } finally {
    settled = true;
  }
}

test('with the reader paused, Codex retiring the request while the reply is still being written is not delivered', async (t) => {
  for (const [retirement, message] of RETIREMENTS) {
    await t.test(retirement, async (child) => {
      const release = Promise.withResolvers<void>();
      let holding = false;
      const { codex, execution, opened } = await pausedAtRequest(child, [REQUESTS[0]![1]], () => (holding ? release.promise : undefined));
      holding = true;
      const receipt = execution.resolveRequest(resolutionFor(opened, 'selected'));
      await receiptOrWrite(receipt, codex);
      assert.deepEqual(replies(codex), [{ id: 'native-request', result: { decision: 'accept' } }]);
      codex.push(message);
      await ingested();
      release.resolve();
      assert.deepEqual(await receipt, RETIRED_DURING_WRITE);
    });
  }
});

// ------------------------------------------------------------------------------------------------
//                JSON-RPC Id Types
// ------------------------------------------------------------------------------------------------

const numeric = { ...REQUESTS[0]![1], id: 1 } as CodexAppServerInboundMessage;
const text = { ...REQUESTS[1]![1], id: '1' } as CodexAppServerInboundMessage;
const marker: CodexAppServerInboundMessage =
  { method: 'item/started', params: { ...turnFields, item: { id: 'marker', type: 'agentMessage', text: '' } } };

/** Everything the turn published up to the marker item Codex sends after `message`. */
async function publishedAfter(codex: ScriptedCodexProcess, execution: AgentProviderTurnExecution, message: CodexAppServerInboundMessage) {
  codex.push(message);
  codex.push(marker);
  return readEventsUntil(execution.outputs, (event) => event.type === 'item.started' && event.providerRefs?.itemId === 'marker', 'the marker item');
}

test('Codex withdrawing request 1 withdraws only 1; the waiting request "1" opens and is answered under its own id', async (t) => {
  const { codex, execution, opened } = await pausedAtRequest(t, [numeric, text]);
  const next = await publishedAfter(codex, execution, resolvedNotification(1));
  const requests = next.filter((event) => event.type === 'request.unavailable' || event.type === 'request.opened');
  assert.deepEqual(requests.map((event) => event.type), ['request.unavailable', 'request.opened']);
  assert.ok(requests[0]?.type === 'request.unavailable' && requests[1]?.type === 'request.opened');
  assert.deepEqual(requests[0].payload, { requestId: opened.payload.request.requestId, reason: 'withdrawn' });
  assert.deepEqual(await execution.resolveRequest(resolutionFor(requests[1], 'selected', 'acceptForSession')), { status: 'delivered' });
  assert.deepEqual(replies(codex), [{ id: '1', result: { decision: 'acceptForSession' } }]);
});

test('Codex requests 1 and "1" are two requests: each gets its own answer under its own id type', async (t) => {
  const { codex, execution, opened } = await pausedAtRequest(t, [numeric, text]);
  assert.equal(opened.payload.request.requestKind, 'approval');
  assert.deepEqual(await execution.resolveRequest(resolutionFor(opened, 'selected')), { status: 'delivered' });
  // Codex's resolution of request 1 leaves request "1" open.
  const next = (await publishedAfter(codex, execution, resolvedNotification(1))).filter(isOpened);
  assert.equal(next.length, 1);
  assert.notEqual(next[0]!.payload.request.requestId, opened.payload.request.requestId);
  assert.deepEqual(await execution.resolveRequest(resolutionFor(next[0]!, 'selected', 'acceptForSession')), { status: 'delivered' });
  assert.deepEqual(replies(codex), [{ id: 1, result: { decision: 'accept' } }, { id: '1', result: { decision: 'acceptForSession' } }]);
  codex.push(resolvedNotification('1'));
  codex.push(turnCompleted);
  const rest = await readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the turn to complete');
  assert.equal(rest.some((event) => event.type === 'request.unavailable'), false);
});
