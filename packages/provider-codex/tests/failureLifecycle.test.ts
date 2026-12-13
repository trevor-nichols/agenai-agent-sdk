// ------------------------------------------------------------------------------------------------
//                failureLifecycle.test.ts - Native turn failure and cleanup ownership through the public driver - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { providerOutputIterator, readProviderOutputs } from './support/providerExecutionReader.js';

const TURN_ID = parseAgentTurnId('codex-failure-turn');
const NOW = '2026-10-11T12:00:00.000Z';
const TURN_INPUT = { turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }] } as const;

function failure(willRetry: boolean, providerTurnId = 'native-turn', codexErrorInfo = 'serverOverloaded'): CodexAppServerInboundMessage {
  return {
    method: 'error',
    params: {
      threadId: 'thread-1', turnId: providerTurnId, willRetry,
      error: { message: 'Native failure', codexErrorInfo, additionalDetails: null },
    },
  };
}

function completed(status: string, error: null | { message: string; codexErrorInfo: string } = null): CodexAppServerInboundMessage {
  return { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'native-turn', status, error } } };
}

async function open(t: TestContext, messages: readonly CodexAppServerInboundMessage[], turnStarted = true) {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: {} },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: 'thread-1' } } },
    ...turnStarted ? [
      { id: 'agenai-codex-5', result: { turn: { id: 'native-turn' } } },
      { method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'native-turn' } } },
    ] satisfies CodexAppServerInboundMessage[] : [],
    ...messages,
  ]);
  const harness = await createCodexTestInstance({ processes: [codex], options: { now: () => new Date(NOW) } });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness, { sessionId: 'codex-failure-session' }));
  return { session, codex };
}

function sentCount(codex: ScriptedCodexProcess, method: string): number {
  return codex.sentMessages.filter((message) => 'method' in message && message.method === method).length;
}

function events(outputs: readonly AgentProviderOutput[]) {
  return outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
}

async function waitForMethod(codex: ScriptedCodexProcess, method: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (sentCount(codex, method) === 0) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${method}.`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test('Codex retry remains active through backpressure and clears failure state after native success', async (t) => {
  const { session, codex } = await open(t, [
    failure(true),
    { method: 'item/agentMessage/delta', params: { threadId: 'thread-1', turnId: 'native-turn', itemId: 'message-1', delta: 'Recovered.' } },
    completed('completed'),
  ]);
  const iterator = providerOutputIterator(session.startTurn(TURN_INPUT).outputs);
  assert.equal((await iterator.next()).value?.kind, 'event');
  const retry = (await iterator.next()).value;
  assert.ok(retry?.kind === 'event' && retry.event.type === 'runtime.retrying');
  assert.equal(sentCount(codex, 'turn/start'), 1);
  const remaining: AgentProviderOutput[] = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    remaining.push(next.value);
  }
  assert.deepEqual(events(remaining).map((event) => event.type), ['content.delta', 'usage.observed', 'turn.completed']);
  const terminal = events(remaining).at(-1);
  assert.equal(terminal?.type === 'turn.completed' ? terminal.payload.outcome : null, 'completed');

  codex.push({ id: 'agenai-codex-6', result: { turn: { id: 'native-turn' } } });
  codex.push({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'native-turn' } } });
  codex.push(completed('failed'));
  const nextTurn = events(await Array.fromAsync(readProviderOutputs(session.startTurn({ ...TURN_INPUT, turnId: parseAgentTurnId('next-requested-turn') }).outputs)));
  const nextTerminal = nextTurn.at(-1);
  assert.ok(nextTerminal?.type === 'turn.completed' && nextTerminal.payload.outcome === 'failed');
  assert.ok(nextTerminal.payload.error);
  assert.equal(nextTerminal.payload.error.category, 'unknown');
  assert.equal(sentCount(codex, 'turn/start'), 2);
});

test('Codex terminal failure uses explicit detail before the exact current-turn fallback and never a retry or foreign turn', async (t) => {
  for (const [name, messages, expectedCategory] of [
    ['nonretrying failure retained', [failure(false), completed('failed')], 'overloaded'],
    ['explicit terminal detail wins', [failure(false), completed('failed', { message: 'Sign in.', codexErrorInfo: 'unauthorized' })], 'authentication'],
    ['retry is not a terminal candidate', [failure(true), completed('failed')], 'unknown'],
    ['foreign turn cannot supply fallback', [failure(false, 'other-turn'), completed('failed')], 'unknown'],
    ['new retry supersedes stale candidate', [failure(false), failure(true), completed('failed')], 'unknown'],
    ['native success supersedes prior diagnostic', [failure(false), completed('completed')], null],
  ] as const) {
    await t.test(name, async (child) => {
      const { session, codex } = await open(child, messages);
      const observed = events(await Array.fromAsync(readProviderOutputs(session.startTurn(TURN_INPUT).outputs)));
      const terminals = observed.filter((event) => event.type === 'turn.completed');
      assert.equal(terminals.length, 1);
      const terminal = terminals[0];
      assert.ok(terminal?.type === 'turn.completed');
      assert.equal(terminal.payload.outcome, expectedCategory === null ? 'completed' : 'failed');
      assert.equal(terminal.payload.error?.category ?? null, expectedCategory);
      assert.equal(sentCount(codex, 'turn/start'), 1);
    });
  }
});

test('Codex cancellation while provider retrying waits for native completion and closes its producer', async (t) => {
  const { session, codex } = await open(t, [failure(true)]);
  const iterator = providerOutputIterator(session.startTurn(TURN_INPUT).outputs);
  await iterator.next();
  const retry = (await iterator.next()).value;
  assert.ok(retry?.kind === 'event' && retry.event.type === 'runtime.retrying');
  let terminalSettled = false;
  const terminalOutput = iterator.next().then((value) => { terminalSettled = true; return value; });
  const interruption = session.interruption.kind === 'supported'
    ? session.interruption.interruptTurn({ turnId: TURN_ID, reason: 'user_requested' })
    : Promise.reject(new Error('Missing Codex interruption.'));
  await waitForMethod(codex, 'turn/interrupt');
  codex.push({ id: 'agenai-codex-6', result: {} });
  assert.equal((await interruption).status, 'accepted');
  assert.equal(terminalSettled, false);
  assert.equal(codex.killed(), false);
  codex.push(completed('interrupted'));
  const usage = (await terminalOutput).value;
  assert.ok(usage?.kind === 'event' && usage.event.type === 'usage.observed');
  const terminal = (await iterator.next()).value;
  assert.ok(terminal?.kind === 'event' && terminal.event.type === 'turn.completed');
  assert.equal(terminal.event.payload.outcome, 'canceled');
  assert.equal((await iterator.next()).done, true);
  await session.close({ reason: 'other' });
  assert.equal(codex.killed(), true);
  assert.equal(sentCount(codex, 'turn/start'), 1);
  assert.deepEqual(codex.sentMessages.find((message) => 'method' in message && message.method === 'turn/interrupt'), {
    id: 'agenai-codex-6', method: 'turn/interrupt', params: { threadId: 'thread-1', turnId: 'native-turn' },
  });
});

test('Codex transport closure after tool output and retry leaves no invented outcome or provider replay', async (t) => {
  const { session, codex } = await open(t, [
    { method: 'item/started', params: { threadId: 'thread-1', turnId: 'native-turn', item: { id: 'command-1', type: 'commandExecution', command: 'pnpm test', status: 'inProgress' } } },
    { method: 'item/commandExecution/outputDelta', params: { threadId: 'thread-1', turnId: 'native-turn', itemId: 'command-1', delta: 'Tests executed.' } },
    failure(true),
  ]);
  let delegated = 0;
  const iterator = providerOutputIterator(session.startTurn({ ...TURN_INPUT, onProviderExecutionStarted() { delegated += 1; } }).outputs);
  const seen: AgentProviderOutput[] = [];
  for (let index = 0; index < 4; index += 1) seen.push((await iterator.next()).value!);
  assert.deepEqual(events(seen).map((event) => event.type), ['turn.started', 'item.started', 'content.delta', 'runtime.retrying']);
  codex.exit(0);
  const settled = (await iterator.next()).value;
  assert.ok(settled?.kind === 'event' && settled.event.type === 'item.completed');
  assert.deepEqual([settled.event.providerRefs?.itemId, settled.event.payload.status], ['command-1', 'failed']);
  const interrupted = (await iterator.next()).value;
  assert.ok(interrupted?.kind === 'event' && interrupted.event.type === 'usage.observed');
  assert.deepEqual(interrupted.event.payload.measurement, { kind: 'unavailable', reasons: ['observation_interrupted'] });
  await assert.rejects(iterator.next(), /closed/u);
  assert.throws(() => session.startTurn({ ...TURN_INPUT, turnId: parseAgentTurnId('forbidden-replay') }), { code: 'session_unusable' });
  await session.close({ reason: 'other' });
  assert.equal(delegated, 1);
  assert.equal(sentCount(codex, 'turn/start'), 1);
});

test('Codex compaction retries and failure detail wait for authoritative operation completion', async (t) => {
  for (const [willRetry, status] of [[true, 'completed'], [false, 'failed']] as const) {
    await t.test(status, async (child) => {
      const { session, codex } = await open(child, [
        { id: 'agenai-codex-5', result: {} },
        { method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'native-turn' } } },
        failure(willRetry),
        { method: 'item/started', params: { threadId: 'thread-1', turnId: 'native-turn', item: { id: 'compact-1', type: 'contextCompaction' } } },
        { method: 'item/completed', params: { threadId: 'thread-1', turnId: 'native-turn', item: { id: 'compact-1', type: 'contextCompaction' } } },
        completed(status),
      ], false);
      assert.equal(session.operations.kind, 'supported');
      if (session.operations.kind !== 'supported') return;
      const [operation] = (await session.operations.listOperations()).operations;
      assert.ok(operation);
      const output: AgentProviderOutput[] = [];
      let delegated = 0;
      const result = await session.operations.invokeOperation({
        invocation: {
          invocationId: parseAgentOperationInvocationId('codex-compaction-failure-test'),
          operationId: operation.operationId, expectedRevision: operation.revision, values: [],
        },
        observationTurnId: TURN_ID,
        onOutput: (value) => { output.push(value); },
        onProviderExecutionStarted() { delegated += 1; },
      });
      assert.equal(result.status, status);
      assert.equal(result.invocationId, 'codex-compaction-failure-test');
      assert.deepEqual(result.error?.category ?? null, status === 'completed' ? null : 'overloaded');
      assert.deepEqual(events(output).map((event) => event.type), ['item.started', 'item.completed', 'usage.observed']);
      assert.equal(delegated, 1);
      assert.equal(sentCount(codex, 'thread/compact/start'), 1);
      await session.close({ reason: 'other' });
    });
  }
});
