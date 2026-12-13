import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentProviderHistoryAnchor, parseAgentSessionId, parseAgentTurnId,
  type AgentRequest, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexJsonObject, CodexJsonRpcId } from '../src/node/protocol.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { createScriptedCodexLogin, outcome, readLogin } from './support/authLogin.js';
import { providerOutputIterator, readEventsUntil, settleWithin } from './support/providerExecutionReader.js';
import { canonicalEvents, createProtocolSessionProcess, protocolTurn, startNativeTurn } from './support/protocolSession.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';

const THREAD = 'paused-controls-thread';
const TURN = 'paused-controls-turn';
const ITEM = { id: 'paused-controls-command', type: 'commandExecution', command: 'printf line' };
const REPLAY_COUNT = 66_000;

function fill(codex: ScriptedCodexProcess, sample = 1) {
  codex.push({ method: 'item/started', params: { threadId: THREAD, turnId: TURN, item: { ...ITEM, status: 'inProgress' } } });
  const status = { method: 'thread/status/changed', params: { threadId: THREAD, status: { type: 'active', activeFlags: [] } } };
  const deltas: string[] = [];
  for (let index = 0; index < REPLAY_COUNT; index++) {
    if (index % sample === 0 || index === REPLAY_COUNT - 1) {
      const delta = `${index}\n`;
      deltas.push(delta);
      codex.push({ method: 'item/commandExecution/outputDelta', params: { threadId: THREAD, turnId: TURN, itemId: ITEM.id, delta } });
    } else codex.push(status);
  }
  assert.equal(codex.process.stdout.isPaused(), true);
  return deltas;
}

function end(codex: ScriptedCodexProcess, status: 'completed' | 'interrupted') {
  codex.push({ method: 'item/completed', params: { threadId: THREAD, turnId: TURN, item: { ...ITEM,
    status: status === 'completed' ? 'completed' : 'declined', exitCode: status === 'completed' ? 0 : 130 } } });
  codex.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, status, items: [] } } });
}

function assertOutput(events: ReturnType<typeof canonicalEvents>, expected: readonly string[], outcome: string) {
  assert.deepEqual(events.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output' ? [event.payload.delta] : []), expected);
  const terminal = events.at(-1);
  assert.ok(terminal?.type === 'turn.completed');
  assert.equal(terminal.payload.outcome, outcome);
}

test('steering settles provisionally at capacity before the reply or before the native record', async (t) => {
  let cases = 0;
  for (const stage of ['reply', 'record'] as const) await t.test(stage, async (t) => {
    const sent = Promise.withResolvers<{ id: CodexJsonRpcId; clientId: string }>();
    const codex = createProtocolSessionProcess({
      threadId: THREAD,
      onTurnStart(process, id) { startNativeTurn(process, id, THREAD, TURN); },
      onMessage(process, request) {
        if ('method' in request && 'id' in request && request.method === 'turn/steer') {
          if (stage === 'record') process.push({ id: request.id, result: { turnId: TURN } });
          sent.resolve({ id: request.id, clientId: String(request.params?.clientUserMessageId) });
        }
      },
    });
    const harness = await createCodexTestInstance({ processes: [codex] });
    t.after(harness.dispose);
    const session = await harness.adapter.createSession(codexSessionInput(harness));
    const execution = session.startTurn(protocolTurn(`paused-steer-${stage}`));
    const reader = providerOutputIterator(execution.outputs);
    const started = await settleWithin(reader.next(), 'the start of the turn');
    assert.ok(!started.done && started.value.kind === 'event' && started.value.event.type === 'turn.started');
    assert.ok(session.steering.kind === 'supported');
    const before = stage === 'reply' ? fill(codex) : undefined;
    const steering = session.steering.steerTurn({ turnId: execution.turnId, parts: [{ type: 'text', text: 'Steered at capacity.' }] });
    const { id, clientId } = await settleWithin(sent.promise, 'the steer to reach Codex');
    if (stage === 'record') await new Promise<void>(setImmediate);
    const expected = before ?? fill(codex);
    if (stage === 'reply') codex.push({ id, result: { turnId: TURN } });
    assert.deepEqual(await settleWithin(steering, 'the steer result while the application is paused'), { status: 'accepted' });
    const native = { id: 'recorded-steer', type: 'userMessage', clientId, content: [{ type: 'text', text: 'Steered at capacity.' }] };
    codex.push({ method: 'item/completed', params: { threadId: THREAD, turnId: TURN, item: native } });
    end(codex, 'completed');
    const output = await Array.fromAsync({ [Symbol.asyncIterator]: () => reader });
    const events = canonicalEvents(output);
    assert.equal(output.length, events.length, 'the late steer receipt was correlated');
    assertOutput(events, expected, 'completed');
    assert.ok(events.findIndex((event) => event.providerRefs?.itemId === native.id)
      > events.findLastIndex((event) => event.type === 'content.delta'), 'the native steering record follows the queued deltas');
    cases++;
  });
  assert.equal(cases, 2);
});

test('steering uses a native record before and at capacity and remains provisional beyond it', async (t) => {
  const rows = [
    { boundary: 'before', deltas: 32_766, status: 'delivered' },
    { boundary: 'at', deltas: 32_767, status: 'delivered' },
    { boundary: 'after', deltas: 32_768, status: 'accepted' },
  ] as const;
  for (const { boundary, deltas, status } of rows) await t.test(boundary, async (t) => {
    const sent = Promise.withResolvers<string>();
    const codex = createProtocolSessionProcess({
      threadId: THREAD,
      onTurnStart(process, id) { startNativeTurn(process, id, THREAD, TURN); },
      onMessage(process, request) {
        if ('method' in request && 'id' in request && request.method === 'turn/steer') {
          process.push({ id: request.id, result: { turnId: TURN } });
          sent.resolve(String(request.params?.clientUserMessageId));
        }
      },
    });
    const harness = await createCodexTestInstance({ processes: [codex] });
    t.after(harness.dispose);
    const session = await harness.adapter.createSession(codexSessionInput(harness));
    const execution = session.startTurn(protocolTurn(`steer-boundary-${boundary}`));
    const reader = providerOutputIterator(execution.outputs);
    const started = await settleWithin(reader.next(), 'the turn start');
    assert.ok(!started.done && started.value.kind === 'event' && started.value.event.type === 'turn.started');
    codex.push({ method: 'item/started', params: { threadId: THREAD, turnId: TURN, item: { ...ITEM, status: 'inProgress' } } });
    const command = await settleWithin(reader.next(), 'the command start');
    assert.ok(!command.done && command.value.kind === 'event' && command.value.event.type === 'item.started');

    assert.ok(session.steering.kind === 'supported');
    const text = 'Continue at the boundary.';
    const steering = session.steering.steerTurn({ turnId: execution.turnId, parts: [{ type: 'text', text }] });
    const clientId = await settleWithin(sent.promise, 'Codex to acknowledge steering');
    await new Promise<void>(setImmediate);
    const expected = Array.from({ length: deltas }, (_, index) => `${index}\n`);
    for (const delta of expected) codex.push({ method: 'item/commandExecution/outputDelta',
      params: { threadId: THREAD, turnId: TURN, itemId: ITEM.id, delta } });
    const native = { type: 'userMessage', id: 'boundary-user-message', clientId, content: [{ type: 'text', text }] };
    codex.push({ method: 'item/completed', params: { threadId: THREAD, turnId: TURN, item: native } });
    assert.deepEqual(await settleWithin(steering, 'steering with the output reader paused'), { status });
    end(codex, 'completed');
    const events = canonicalEvents(await Array.fromAsync({ [Symbol.asyncIterator]: () => reader }));
    assertOutput(events, expected, 'completed');
    assert.ok(events.findIndex((event) => event.providerRefs?.itemId === native.id)
      > events.findLastIndex((event) => event.type === 'content.delta'));
  });
  assert.equal(rows.length, 3);
});

const GRANT = { network: { enabled: true } };
const command = { name: 'command approval', method: 'item/commandExecution/requestApproval', params: {
  itemId: 'approval-command', command: 'ls', cwd: '/workspace', availableDecisions: ['accept'],
}, reply: { decision: 'accept' } };
const OPEN_REQUESTS: readonly { name: string; method: string; params: CodexJsonObject; reply: CodexJsonObject }[] = [
  command,
  { name: 'file approval', method: 'item/fileChange/requestApproval', params: { itemId: 'approval-file' }, reply: { decision: 'accept' } },
  { name: 'permission approval', method: 'item/permissions/requestApproval', params: { itemId: 'grant', cwd: '/workspace', permissions: GRANT },
    reply: { permissions: GRANT, scope: 'turn' } },
  { name: 'native question', method: 'item/tool/requestUserInput', params: { itemId: 'question', questions: [{ id: 'name', header: 'Name', question: 'Name?', isOther: false }] },
    reply: { answers: { name: { answers: ['user_note: answer'] } } } },
  { name: 'MCP form', method: 'mcpServer/elicitation/request', params: { serverName: 'matrix', mode: 'form', message: 'Name?',
    requestedSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } },
    reply: { action: 'accept', content: { name: 'answer' } } },
  { name: 'MCP URL', method: 'mcpServer/elicitation/request', params: { serverName: 'matrix', mode: 'url', message: 'Open?', url: 'https://example.test/' },
    reply: { action: 'accept' } },
  { name: 'MCP tool approval', method: 'mcpServer/elicitation/request', params: { serverName: 'matrix', mode: 'form', message: 'Run?',
    requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call' } }, reply: { action: 'accept' } },
];

function replyTo(request: AgentRequest): AgentRequestResolution {
  if (request.requestKind === 'approval') return { requestKind: 'approval', requestId: request.requestId,
    disposition: 'selected', optionId: request.options[0]!.optionId };
  const field = request.fields[0];
  assert.ok(field?.kind === 'text' || field?.kind === 'single_select');
  return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: [field.kind === 'text'
    ? { kind: 'text', fieldId: field.fieldId, value: 'answer' }
    : { kind: 'single_select', fieldId: field.fieldId, value: field.options[0]!.value }] };
}

test('every open request kind remains answerable through the registry after a provisional interrupt', async (t) => {
  let cases = 0;
  for (const row of OPEN_REQUESTS) await t.test(row.name, async (t) => {
    const interruption = Promise.withResolvers<CodexJsonRpcId>();
    const codex = createProtocolSessionProcess({
      threadId: THREAD,
      onTurnStart(process, id) {
        startNativeTurn(process, id, THREAD, TURN);
        process.push({ id: 'member-request', method: row.method, params: { threadId: THREAD, turnId: TURN, ...row.params } });
      },
      onMessage(_process, message) {
        if ('method' in message && 'id' in message && message.method === 'turn/interrupt') interruption.resolve(message.id);
      },
    });
    const harness = await createCodexTestInstance({ processes: [codex] });
    t.after(harness.dispose);
    const session = await harness.adapter.createSession(codexSessionInput(harness));
    const execution = session.startTurn(protocolTurn('paused-request'));
    const events = await readEventsUntil(execution.outputs, (event) => event.type === 'request.opened', 'a native request');
    const opening = events.at(-1);
    assert.ok(opening?.type === 'request.opened');
    const expected = fill(codex, 22_000);
    assert.equal(expected.length, 4);
    assert.ok(session.interruption.kind === 'supported');
    const result = session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested' });
    const id = await settleWithin(interruption.promise, 'Codex to receive the interrupt');
    codex.push({ id, result: {} });
    assert.deepEqual(await settleWithin(result, 'provisional interrupt under backpressure'), { status: 'accepted' });
    assert.deepEqual(codex.sentMessages.filter((message) => !('method' in message)), []);
    assert.deepEqual(await settleWithin(execution.resolveRequest({ resolution: replyTo(opening.payload.request) }), 'answer of the live request while paused'),
      { status: 'delivered' });
    assert.deepEqual(codex.sentMessages.filter((message) => !('method' in message)), [{ id: 'member-request', result: row.reply }]);
    codex.push({ method: 'serverRequest/resolved', params: { threadId: THREAD, requestId: 'member-request' } });
    end(codex, 'interrupted');
    const reader = providerOutputIterator(execution.outputs);
    const later = canonicalEvents(await Array.fromAsync({ [Symbol.asyncIterator]: () => reader }));
    assertOutput(later, expected, 'canceled');
    cases++;
  });
  assert.equal(cases, 7);
});

test('idle-session controls refuse admission and branching and authentication use independent connections at turn capacity', async (t) => {
  const codex = createProtocolSessionProcess({ threadId: THREAD, onTurnStart(process, id) { startNativeTurn(process, id, THREAD, TURN); } });
  const source = { id: THREAD, sessionId: THREAD, forkedFromId: null, turns: [{ id: 'previous', status: 'completed' }] };
  const child = { ...source, id: 'forked-under-pressure', sessionId: 'forked-under-pressure', forkedFromId: THREAD };
  const fork = createScriptedCodexProcess([], (message, process) => {
    if (!('method' in message && 'id' in message)) return;
    if (message.method === 'initialize') process.push({ id: message.id, result: { userAgent: 'codex_cli_rs/0.167.2' } });
    else if (message.method === 'config/read') process.push({ id: message.id, result: { config: {} } });
    else if (message.method === 'configRequirements/read') process.push({ id: message.id, result: { requirements: null } });
    if (message.method === 'thread/read') process.push({ id: message.id, result: { thread: message.params?.threadId === THREAD ? source : child } });
    if (message.method === 'thread/fork') process.push({ id: message.id, result: { thread: child } });
  });
  const login = createScriptedCodexLogin();
  const logout = createScriptedCodexLogin();
  const harness = await createCodexTestInstance({ processes: [codex, fork, login.codex, logout.codex] });
  t.after(harness.dispose);
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const execution = session.startTurn(protocolTurn('paused-idle-only'));
  const reader = providerOutputIterator(execution.outputs);
  const started = await settleWithin(reader.next(), 'the active turn');
  assert.ok(!started.done && started.value.kind === 'event' && started.value.event.type === 'turn.started');
  assert.ok(session.configuration.kind === 'selectable' && session.operations.kind === 'supported');
  const catalog = await session.configuration.listConfiguration();
  const field = catalog.fields.find((field) => field.fieldKind === 'single_select');
  assert.ok(field?.fieldKind === 'single_select');
  const expected = fill(codex, 22_000);
  assert.equal(expected.length, 4);
  const sent = codex.sentMessages.length;
  const attempts = [
    () => session.configuration.kind === 'selectable' && session.configuration.applyConfigurationSelection({
      selection: { key: field.key, expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision,
        value: { fieldKind: 'single_select', optionId: field.options[0]!.optionId } },
    }),
    () => session.operations.kind === 'supported' && session.operations.invokeOperation({
      invocation: { operationId: parseAgentOperationId('compact-context'), invocationId: parseAgentOperationInvocationId('paused-compact'), expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('paused-compact'),
    }),
    () => session.operations.kind === 'supported' && session.operations.invokeOperation({
      invocation: { operationId: parseAgentOperationId('revert'), invocationId: parseAgentOperationInvocationId('paused-revert'), expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('paused-revert'),
    }),
  ];
  for (const attempt of attempts) await assert.rejects(settleWithin(Promise.resolve().then(attempt), 'the admission refusal'), /active|idle|owns an execution|offered operation/u);
  assert.equal(attempts.length, 3);
  assert.ok(harness.adapter.branching.kind === 'through_turn');
  const branched = await settleWithin(harness.adapter.branching.branchSession({
    ...codexSessionInput(harness, { sessionId: 'forked-at-capacity' }),
    source: { sessionId: parseAgentSessionId('paused-original'), binding: session.binding,
      throughTurn: { turnId: parseAgentTurnId('previous'), historyAnchor: parseAgentProviderHistoryAnchor('previous') } },
  }), 'branch on an independent connection while the source reader waits');
  assert.equal(branched.binding.conversationId, child.id);
  assert.deepEqual(fork.sentMessages.flatMap((message) => 'method' in message && 'id' in message ? [message.method] : []),
    ['initialize', 'config/read', 'configRequirements/read', 'thread/read', 'thread/fork', 'thread/read', 'thread/read']);
  await branched.close({ reason: 'idle' });
  const auth = harness.adapter.authentication;
  assert.ok(auth.kind === 'supported' && auth.signOut);
  const open = new Set<AsyncIterator<AgentProviderOutput>>();
  t.after(() => { for (const iterator of open) void iterator.return?.().catch(() => undefined); });
  const attemptId = 'paused-login';
  const attempt = readLogin(auth.start({ attemptId, flow: 'browser' }), open);
  await settleWithin(attempt.untilAwaitingUser(), 'login on a separate connection');
  const ending = attempt.rest();
  assert.deepEqual(await settleWithin(auth.cancel({ attemptId, reason: 'user_requested' }), 'login cancel on a separate connection'),
    { status: 'canceled' });
  assert.deepEqual((await ending).map(outcome), ['canceled']);
  assert.deepEqual(login.params('account/login/cancel'), [{ loginId: login.loginId }]);
  assert.deepEqual(await settleWithin(auth.signOut(), 'sign-out on a separate connection'), { status: 'completed' });
  assert.deepEqual(logout.params('account/logout'), [null]);
  assert.equal(codex.sentMessages.length, sent);
  end(codex, 'completed');
  assertOutput(canonicalEvents(await Array.fromAsync({ [Symbol.asyncIterator]: () => reader })), expected, 'completed');
});
