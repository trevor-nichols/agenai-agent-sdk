// ------------------------------------------------------------------------------------------------
//                turnTeardown.test.ts - One interrupt per native turn, owned until Codex reports its end - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { collectedWithin, providerOutputIterator, readEventsUntil, settleWithin, waitUntil } from './support/providerExecutionReader.js';

const THREAD = 'thread-teardown';
const TURN = 'turn-teardown';
const TURN_ID = parseAgentTurnId('codex-teardown-turn');
const INTERRUPT = { id: 'agenai-codex-6', method: 'turn/interrupt', params: { threadId: THREAD, turnId: TURN } };

const isInterrupt = (message: CodexAppServerOutboundMessage) => 'method' in message && message.method === 'turn/interrupt';
const interrupts = (codex: ScriptedCodexProcess) => codex.sentMessages.filter(isInterrupt);

/** A session whose turn Codex is running; `onInterrupt` may hold or fail the interrupt's write. */
async function runningTurn(t: TestContext, onInterrupt?: () => Promise<void>) {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: THREAD } } },
    { id: 'agenai-codex-5', result: { turn: { id: TURN, items: [], status: 'inProgress' } } },
    { method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'inProgress' } } },
  ] as CodexAppServerInboundMessage[], (message) => (onInterrupt && isInterrupt(message) ? onInterrupt() : undefined));
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const execution = session.startTurn({ turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }] });
  await readEventsUntil(execution.outputs, (event) => event.type === 'turn.started', 'the turn to start');
  return { codex, session, execution };
}

function interrupt(session: AgentProviderSession) {
  assert.ok(session.interruption.kind === 'supported');
  return Promise.resolve(session.interruption.interruptTurn({ turnId: TURN_ID, reason: 'user_requested' }));
}

const untilInterrupts = async (codex: ScriptedCodexProcess, count: number, stopped = () => false) => {
  while (!stopped() && interrupts(codex).length < count) await new Promise<void>(setImmediate);
};

const untilSent = (codex: ScriptedCodexProcess) => waitUntil(() => interrupts(codex).length > 0, 'turn/interrupt');

/** Waits until `outcome` settles or Codex has received `count` interrupts, whichever comes first. */
async function outcomeOrInterrupts(outcome: Promise<unknown>, codex: ScriptedCodexProcess, count: number) {
  let settled = false;
  try {
    await settleWithin(Promise.race([outcome, untilInterrupts(codex, count, () => settled)]), 'an interrupt outcome or write');
  } finally {
    settled = true;
  }
}

// ------------------------------------------------------------------------------------------------
//                Joined And Owned
// ------------------------------------------------------------------------------------------------

test('with the interrupt acknowledged and the terminal held back, a repeated interrupt returns accepted without a second write', async (t) => {
  const { codex, session, execution } = await runningTurn(t);
  const first = interrupt(session);
  await untilSent(codex);
  codex.push({ id: 'agenai-codex-6', result: {} });
  assert.deepEqual(await settleWithin(first, 'the first interrupt outcome'), { status: 'accepted' });

  const repeated = interrupt(session);
  await outcomeOrInterrupts(repeated, codex, 2);
  assert.deepEqual(interrupts(codex), [INTERRUPT]);
  assert.deepEqual(await repeated, { status: 'accepted' });

  codex.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'interrupted', error: null } } });
  const ending = await readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the interrupted terminal');
  const terminal = ending.at(-1);
  assert.ok(terminal?.type === 'turn.completed');
  assert.equal(terminal.payload.outcome, 'canceled');
});

test('interrupts sent while the first is still being written join it', async (t) => {
  const release = Promise.withResolvers<void>();
  const { codex, session } = await runningTurn(t, () => release.promise);
  const first = interrupt(session);
  await untilSent(codex);
  const second = interrupt(session);
  release.resolve();
  codex.push({ id: 'agenai-codex-6', result: {} });
  const both = Promise.all([first, second]);
  await outcomeOrInterrupts(both, codex, 2);
  assert.deepEqual(interrupts(codex), [INTERRUPT]);
  assert.deepEqual(await both, [{ status: 'accepted' }, { status: 'accepted' }]);
});

test("a caller that joins an interrupt waits on Codex's settlement, never on another caller's signal, and its own abort is accepted", async (t) => {
  const { codex, session } = await runningTurn(t);
  assert.ok(session.interruption.kind === 'supported');
  const control = session.interruption;
  const withSignal = (signal?: AbortSignal) =>
    Promise.resolve(control.interruptTurn({ turnId: TURN_ID, reason: 'user_requested', ...(signal ? { signal } : {}) }));
  const leaving = new AbortController();
  const first = withSignal(leaving.signal);
  await untilSent(codex);
  const joined = withSignal();
  const ownAbort = new AbortController();
  const third = withSignal(ownAbort.signal);
  leaving.abort();
  ownAbort.abort();
  assert.deepEqual(await settleWithin(Promise.all([first, third]), 'the aborted callers'), [{ status: 'accepted' }, { status: 'accepted' }]);
  const early = await Promise.race([joined.then(() => 'settled'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 20))]);
  codex.push({ id: 'agenai-codex-6', error: { code: -32600, message: 'Codex refused to interrupt.' } });
  const result = await settleWithin(joined, "the joined caller's outcome");
  assert.deepEqual({ early, status: result.status, code: result.status === 'failed' ? result.error?.code : null, sent: interrupts(codex) },
    { early: 'waiting', status: 'failed', code: 'codex_turn_interrupt_rejected', sent: [INTERRUPT] });
});

// ------------------------------------------------------------------------------------------------
//                Ended By Codex First
// ------------------------------------------------------------------------------------------------

test('an interrupt after Codex ended the turn, before anything read that end, fails as already ended and sends Codex nothing', async (t) => {
  const { codex, session, execution } = await runningTurn(t);
  // The open approval keeps the connection reading once the turn's reader pauses, as Codex's messages arrive.
  codex.push({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: {
    threadId: THREAD, turnId: TURN, itemId: 'command-1', startedAtMs: 1, command: 'pnpm test', cwd: '/workspace', availableDecisions: ['accept', 'decline'],
  } });
  await readEventsUntil(execution.outputs, (event) => event.type === 'request.opened', 'the approval to open');
  codex.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'completed', error: null } } });
  await new Promise<void>((resolve) => setTimeout(resolve, 25));

  const late = interrupt(session);
  await outcomeOrInterrupts(late, codex, 1);
  assert.deepEqual(interrupts(codex), []);
  const result = await late;
  assert.deepEqual([result.status, result.status === 'failed' ? result.error?.code : null], ['failed', 'codex_turn_interrupt_turn_ended']);
  const terminal = (await readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the native terminal')).at(-1);
  assert.ok(terminal?.type === 'turn.completed');
  assert.equal(terminal.payload.outcome, 'completed');
});

// ------------------------------------------------------------------------------------------------
//                Outcomes, Never Throws
// ------------------------------------------------------------------------------------------------

test('every interrupt result is an outcome: refused, or written with its receipt lost', async (t) => {
  await t.test('refused by Codex, then sent again', async (child) => {
    const { codex, session } = await runningTurn(child);
    const refused = interrupt(session);
    await untilSent(codex);
    codex.push({ id: 'agenai-codex-6', error: { code: -32600, message: 'No active turn to interrupt.' } });
    const result = await settleWithin(refused, 'the refused interrupt outcome');
    assert.deepEqual([result.status, result.status === 'failed' ? result.error?.code : null], ['failed', 'codex_turn_interrupt_rejected']);
    const retried = interrupt(session);
    await outcomeOrInterrupts(retried, codex, 2);
    assert.deepEqual(interrupts(codex), [INTERRUPT, { ...INTERRUPT, id: 'agenai-codex-7' }]);
    codex.push({ id: 'agenai-codex-7', result: {} });
    assert.deepEqual(await settleWithin(retried, 'the retried interrupt outcome'), { status: 'accepted' });
  });

  await t.test('written, then Codex exits before acknowledging', async (child) => {
    const { codex, session } = await runningTurn(child);
    const lost = interrupt(session);
    await untilSent(codex);
    codex.exit(1);
    assert.deepEqual(await settleWithin(lost, 'the interrupt outcome'), { status: 'accepted' });
  });

  await t.test('the write fails once dispatched, so whether Codex read it is unknown', async (child) => {
    const { session } = await runningTurn(child, () => Promise.reject(new Error('EPIPE')));
    assert.deepEqual(await settleWithin(interrupt(session), 'the interrupt outcome'), { status: 'accepted' });
  });
});

// ------------------------------------------------------------------------------------------------
//                Canceled Before Codex's Receipt
// ------------------------------------------------------------------------------------------------

/** A turn the caller canceled once Codex had its `turn/start`, whose receipt Codex has not sent yet. */
async function canceledBeforeReceipt(t: TestContext) {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: THREAD } } },
  ] as CodexAppServerInboundMessage[]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const cancel = new AbortController();
  const execution = session.startTurn({
    turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }], signal: cancel.signal,
  });
  const outputs = providerOutputIterator(execution.outputs).next().then(() => 'an output', String);
  await waitUntil(() => codex.sentMessages.some((message) => 'method' in message && message.method === 'turn/start'), 'turn/start');
  cancel.abort('user_canceled');
  assert.equal(await settleWithin(outputs, 'the canceled outputs to end'), 'AbortError: The agent operation was aborted.');
  return { codex, session };
}

test("a turn canceled while Codex holds back its turn/start receipt does not keep the session from closing", async (t) => {
  const { session } = await canceledBeforeReceipt(t);
  await settleWithin(session.close({ reason: 'other' }), 'the session to close without the receipt');
});

test("a turn canceled after Codex received its turn/start gets Codex's interrupt once Codex's receipt names it, and only that one", async (t) => {
  const { codex, session } = await canceledBeforeReceipt(t);
  codex.push({ id: 'agenai-codex-5', result: { turn: { id: TURN, items: [], status: 'inProgress' } } });
  assert.deepEqual(await collectedWithin(() => interrupts(codex)), [INTERRUPT]);
  codex.push({ id: 'agenai-codex-6', result: {} });
  codex.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'interrupted', error: null } } });
  await settleWithin(session.close({ reason: 'other' }), 'the session to close once Codex ended the turn');
  assert.deepEqual(interrupts(codex), [INTERRUPT]);
});
