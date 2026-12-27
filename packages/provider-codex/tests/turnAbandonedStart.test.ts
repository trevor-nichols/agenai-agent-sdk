// ------------------------------------------------------------------------------------------------
//                turnAbandonedStart.test.ts - A turn left unread holds the next turn/start until Codex ends it - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentEnvironmentId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';
import { ProviderTurnNotStartedError } from '@agen-ai/provider-kit';

import type { CodexAppServerRequest } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import type { ProviderDiagnostic } from './support/processInstance.js';
import { providerOutputIterator, readEventsUntil, readProviderOutputs, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { report } from './support/selectionTurn.js';
import { turnCompleted } from './support/subagentTurn.js';
import { codexTestConfiguration } from './support/testConfiguration.js';
import { approvedSession, submit, task } from './support/verifiedSession.js';

const THREAD = 'thread-abandoned';

/** Codex messages reach the provider through a pipe; this outlasts their delivery. */
const ingested = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

const sent = (codex: ScriptedCodexProcess, method: string) => codex.sentMessages.filter(
  (message): message is CodexAppServerRequest => 'method' in message && 'id' in message && message.method === method);
const interrupted = (turnId: string) => ({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: turnId, items: [], status: 'interrupted' } } });
const turnIdOf = (name: string) => parseAgentTurnId(`codex-${name}-turn`);

const startTurn = (session: AgentProviderSession, name: string, signal?: AbortSignal) => session.startTurn({
  turnId: turnIdOf(name), interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }],
  ...(signal === undefined ? {} : { signal }),
});

/** The turn's first output, or the error its outputs end with. */
const firstOutcome = (execution: ReturnType<AgentProviderSession['startTurn']>) =>
  providerOutputIterator(execution.outputs).next().then(() => 'an output' as const, (error: unknown) => error);

const WAITING = { reasonCode: 'codex_turn_waiting_for_previous_turn', exitCode: null, signal: null, stderrBytes: 0 };
const reasons = (diagnostics: readonly ProviderDiagnostic[]) =>
  diagnostics.map(({ harnessLogs: _logs, ...diagnostic }) => diagnostic);

/** A turn that ended before anything reached Codex, as the provider reports it. */
function assertNotStarted(outcome: unknown) {
  assert.ok(outcome instanceof ProviderTurnNotStartedError, `expected a turn that did not start, got ${String(outcome)}`);
  assert.equal(outcome.outcome, 'canceled');
}

/**
 * A session whose first turn's reader left once it started. Codex acknowledges the interrupt that follows and
 * holds back the turn's terminal until the test sends it. The runtime retires a session whose turn was left
 * unread, so only the provider's own session shows a next turn.
 */
async function abandonedTurn(t: TestContext) {
  const diagnostics: ProviderDiagnostic[] = [];
  const codex = createScriptedCodexProcess([], (message, process) => {
    if (!('method' in message) || !('id' in message)) return;
    const { id, method } = message;
    if (method === 'initialize') process.push({ id, result: { userAgent: 'codex_cli_rs/0.167.2' } });
    else if (method === 'config/read') process.push({ id, result: { config: {} } });
    else if (method === 'thread/start') process.push({ id, result: { thread: { id: THREAD } } });
    else if (method === 'turn/start') {
      const turn = { id: `turn-${sent(process, 'turn/start').length}`, items: [], status: 'inProgress' };
      process.push({ id, result: { turn } });
      process.push({ method: 'turn/started', params: { threadId: THREAD, turn } });
    } else process.push({ id, result: {} });
  });
  const harness = await materializeProbedCodexInstance({
    session: () => codex, options: { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } },
  });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.createSession({
    sessionId, workingDirectory, configuration: codexTestConfiguration('codex-abandoned'), onBindingCreated() {},
  });
  const left = startTurn(session, 'left');
  await readEventsUntil(left.outputs, (event) => event.type === 'turn.started', 'the first turn to start');
  await settleWithin(Promise.resolve(providerOutputIterator(left.outputs).return?.()), 'the reader to leave');
  await waitUntil(() => sent(codex, 'turn/interrupt').length === 1, "Codex's interrupt for the turn left unread");
  await ingested();
  assert.deepEqual(diagnostics, []);
  return { codex, session, diagnostics };
}

// ------------------------------------------------------------------------------------------------
//                Codex's Turn End, Not Its Interrupt Receipt
// ------------------------------------------------------------------------------------------------

test("the next turn reaches Codex only once Codex ended the turn left unread, not when it acknowledged that turn's interrupt", async (t) => {
  const { codex, session, diagnostics } = await abandonedTurn(t);
  assert.deepEqual(sent(codex, 'turn/interrupt').map(({ params }) => params), [{ threadId: THREAD, turnId: 'turn-1' }]);

  const next = startTurn(session, 'next');
  const started = readEventsUntil(next.outputs, (event) => event.type === 'turn.started', 'the next turn to start');
  started.catch(() => undefined);
  await ingested();
  // Codex would steer a turn/start into the turn it is still running and drop it with that turn's pending input.
  assert.equal(sent(codex, 'turn/start').length, 1);
  assert.deepEqual(reasons(diagnostics), [WAITING]);

  codex.push(interrupted('turn-1'));
  await started;
  assert.equal(sent(codex, 'turn/start').length, 2);
  assert.deepEqual(reasons(diagnostics), [WAITING]);
});

// ------------------------------------------------------------------------------------------------
//                The Waiting Turn's Own Exits: Its Cancel And The Session's Close
// ------------------------------------------------------------------------------------------------

test("a next turn canceled while it waits ends not started with nothing written, and the earlier turn's end still frees the session", async (t) => {
  const { codex, session, diagnostics } = await abandonedTurn(t);
  const cancel = new AbortController();
  let earlierEnded = false;
  const outcome = firstOutcome(startTurn(session, 'canceled', cancel.signal)).then((value) => ({ value, earlierEnded }));
  await ingested();
  assert.deepEqual(reasons(diagnostics), [WAITING]);
  cancel.abort('user_canceled');
  await ingested();
  earlierEnded = true;
  codex.push(interrupted('turn-1'));

  const ended = await outcome;
  assertNotStarted(ended.value);
  assert.equal(ended.earlierEnded, false, 'the cancel, not the earlier turn ending, ended the wait');
  await ingested();
  assert.equal(sent(codex, 'turn/start').length, 1);

  const third = startTurn(session, 'third');
  await readEventsUntil(third.outputs, (event) => event.type === 'turn.started', 'the third turn to start');
  assert.equal(sent(codex, 'turn/start').length, 2);
  assert.deepEqual(reasons(diagnostics), [WAITING]);
});

test('closing the session ends a next turn waiting for the turn left unread, not started and with nothing written', async (t) => {
  const { codex, session, diagnostics } = await abandonedTurn(t);
  let closed = false;
  const outcome = firstOutcome(startTurn(session, 'closed')).then((value) => ({ value, closed }));
  await ingested();
  assert.deepEqual(reasons(diagnostics), [WAITING]);
  await settleWithin(Promise.resolve(session.close({ reason: 'other' })), 'the session to close');
  closed = true;

  const ended = await outcome;
  assertNotStarted(ended.value);
  assert.equal(ended.closed, false, 'the close ended the wait before the session finished closing');
  assert.equal(sent(codex, 'turn/start').length, 1);
});

// ------------------------------------------------------------------------------------------------
//                Controls Aimed At The Waiting Turn Stay With It
// ------------------------------------------------------------------------------------------------

test('interrupting a next turn while it waits cancels that turn alone: the turn left unread gets no second interrupt and nothing starts', async (t) => {
  const { codex, session } = await abandonedTurn(t);
  let earlierEnded = false;
  const outcome = firstOutcome(startTurn(session, 'interrupted')).then((value) => ({ value, earlierEnded }));
  await ingested();
  assert.ok(session.interruption.kind === 'supported');
  assert.deepEqual(await session.interruption.interruptTurn({ turnId: turnIdOf('interrupted'), reason: 'user_requested' }), { status: 'canceled' });
  await ingested();
  earlierEnded = true;
  codex.push(interrupted('turn-1'));

  const ended = await outcome;
  assertNotStarted(ended.value);
  assert.equal(ended.earlierEnded, false, 'the interrupt, not the earlier turn ending, ended the wait');
  await ingested();
  assert.equal(sent(codex, 'turn/interrupt').length, 1);
  assert.equal(sent(codex, 'turn/start').length, 1);
});

test('steering a next turn while it waits is rejected with nothing written: the turn Codex runs is the one left unread', async (t) => {
  const { codex, session } = await abandonedTurn(t);
  const next = startTurn(session, 'steered');
  const started = readEventsUntil(next.outputs, (event) => event.type === 'turn.started', 'the next turn to start');
  started.catch(() => undefined);
  await ingested();
  assert.ok(session.steering.kind === 'supported');
  assert.deepEqual(await session.steering.steerTurn({ turnId: turnIdOf('steered'), parts: [{ type: 'text', text: 'Only the parser.' }] }), {
    status: 'rejected', error: {
      code: 'codex_turn_steer_active_turn_unavailable', message: 'Codex does not have an active turn that accepts steering.',
      category: 'unknown', recovery: { kind: 'unknown' },
    },
  });
  assert.equal(sent(codex, 'turn/steer').length, 0);

  codex.push(interrupted('turn-1'));
  await started;
  assert.equal(sent(codex, 'turn/start').length, 2);
});

// ------------------------------------------------------------------------------------------------
//                Verified turn IDs are local to the thread
// ------------------------------------------------------------------------------------------------

async function verifiedParent(t: TestContext) {
  const end = Promise.withResolvers<void>();
  t.after(() => end.resolve());
  const diagnostics: ProviderDiagnostic[] = [];
  const run = await approvedSession(t, {
    options: { onDiagnostic: (event) => { diagnostics.push(event); } },
    reads: { 'turn/interrupt': () => ({ result: {} }) },
    turn: ({ count, threadId }) => count === 1 ? {
      terminalAfter: end.promise,
      beforeReceipt: [{ method: 'thread/settings/updated', params: {
        threadId, threadSettings: { model: 'gpt-5.6-luna', effort: 'low', modelProvider: 'openai' },
      } }],
    } : {},
  });
  const { session, peer } = run;
  // The environment reader keeps the connection receiving while the turn reader is paused or gone.
  const stop = new AbortController();
  t.after(() => stop.abort());
  assert.equal(session.environment.kind, 'read_and_watch');
  const routed = session.environment.watchEnvironment({
    signal: stop.signal, environmentId: parseAgentEnvironmentId('parent-completion'),
  })[Symbol.asyncIterator]().next();
  const { outputs } = session.startTurn(task);
  await readEventsUntil(outputs, event => event.type === 'turn.started', 'the parent start');
  const next = () => submit(session, { turnId: turnIdOf('following') });
  async function completeChild() {
    run.process().push(turnCompleted('child', 'native-1'));
    run.process().push({ method: 'skills/changed', params: {} });
    assert.ok(!(await settleWithin(routed, 'the frame following the child completion')).done);
    assert.equal(peer.writes('turn/start').length, 1);
  }
  return { run, outputs, diagnostics, next, completeChild, end };
}

test('a child with the same turn ID cannot erase a queued parent completion', async (t) => {
  const { run, outputs, next, completeChild } = await verifiedParent(t);
  run.process().push(turnCompleted(run.session.binding.conversationId, 'native-1'));
  await completeChild();
  const selection = report(await Array.fromAsync(readProviderOutputs(outputs)));
  assert.equal(selection.kind, 'reported');
  assert.equal(selection.admission, 'checked_before_send');
  await next();
  assert.equal(run.peer.writes('turn/start').length, 2);
});

test('a child with the same turn ID cannot release a waiting submission', async (t) => {
  const { run, outputs, diagnostics, next, completeChild, end } = await verifiedParent(t);
  await providerOutputIterator(outputs).return?.();
  await waitUntil(() => run.peer.receipts('turn/interrupt').length === 1, 'the interrupt receipt');
  const waiting = next();
  waiting.catch(() => undefined);
  await waitUntil(() => diagnostics.some(event => event.reasonCode === WAITING.reasonCode), 'the next turn to wait');
  await completeChild();
  end.resolve();
  await waiting;
  assert.equal(run.peer.writes('turn/start').length, 2);
});
