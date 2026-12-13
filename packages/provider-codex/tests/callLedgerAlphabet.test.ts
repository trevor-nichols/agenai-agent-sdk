// ------------------------------------------------------------------------------------------------
//                callLedgerAlphabet.test.ts - Every caller behaviour over every transport behaviour, at the cap's bounds, against each call's exact outcome - Dependencies: ledgerAlphabet
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { readEventsUntil, settleWithin, waitUntil } from './support/providerExecutionReader.js';

import { createScriptedCodexLogin, createCodexLoginTestInstance, outcome } from './support/authLogin.js';
import { closeHarness } from './support/closeHarness.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { fakeClock } from './support/fakeClock.js';
import { runAuthCallScenario } from './support/authCallScenarios.js';
import { completed, interruptReports, noActiveTurn, openTurn } from './support/interruptTurn.js';
import { CALLERS, COUNTS, TRANSPORTS, ledgerExpected, ledgerScenarios, runLedgerScenario, type LedgerScenario } from './support/ledgerAlphabet.js';

/** Every way the scenarios that `shape` selects differ from their model, in order. */
async function wrongIn(shape: (scenario: LedgerScenario) => boolean): Promise<string[]> {
  const wrong: string[] = [];
  for (const scenario of ledgerScenarios().filter(shape)) {
    const expected = ledgerExpected(scenario);
    const actual = await runLedgerScenario(scenario);
    const callers = expected.map((each) => each.caller);
    const reports = expected.flatMap((each) => each.report === null ? [] : [each.report]);
    if (JSON.stringify(actual.callers) !== JSON.stringify(callers)) wrong.push(`${JSON.stringify(scenario)}: callers ${summary(actual.callers)}, the model ${summary(callers)}`);
    if (JSON.stringify(actual.reports) !== JSON.stringify(reports)) wrong.push(`${JSON.stringify(scenario)}: reports ${summary(actual.reports)}, the model ${summary(reports)}`);
  }
  return wrong;
}

test("the ledger's alphabet is item 7's, written whole", () => {
  assert.deepEqual(CALLERS, ['waits', 'aborts', 'deferred']);
  assert.deepEqual(TRANSPORTS, ['answer', 'refusal', 'write_error_after_delivery', 'reply_burst_at_exit', 'stream_loss']);
  assert.deepEqual(COUNTS, [1, 2, 64, 65]);
  assert.equal(ledgerScenarios().length, 3 * 5 * 4);
});

test("every call's caller sees exactly its model's outcome, and every call its caller left reports exactly once, in order", { timeout: 120_000 }, async () => {
  assert.deepEqual(await wrongIn(() => true), []);
});

// Each of review 43 A's ledger findings is a shape of the alphabet.
test('43 A P1 4: a call whose write failed after Codex received it settles by Codex\'s answer, for every caller and count', { timeout: 60_000 }, async () => {
  assert.deepEqual(await wrongIn((scenario) => scenario.transport === 'write_error_after_delivery'), []);
});

test("43 A P1 5: replies Codex wrote as it exits settle their calls as answered, never as unanswered", { timeout: 60_000 }, async () => {
  assert.deepEqual(await wrongIn((scenario) => scenario.transport === 'reply_burst_at_exit'), []);
});

test('43 A item 4: a provisional return frees its capacity, and no call past the cap loses its late outcome', { timeout: 60_000 }, async () => {
  assert.deepEqual(await wrongIn((scenario) => scenario.caller === 'deferred' && scenario.count > 64), []);
});

/** A list as runs of equal entries, `entry × n`. */
function summary(entries: readonly string[]): string {
  const runs: string[] = [];
  for (let index = 0; index < entries.length;) {
    let end = index;
    while (end < entries.length && entries[end] === entries[index]) end += 1;
    runs.push(`${entries[index]} × ${end - index}`);
    index = end;
  }
  return `[${runs.join(', ')}]`;
}

const departures = [[true], [true, true], [true, false]] as const;
for (const abort of departures) for (const ending of ['answer', 'refusal', 'exit'] as const) {
  test(`turn/interrupt with callers leaving ${abort.join(',')} and native outcome ${ending}`, { timeout: 5_000 }, async (t) => {
    const { codex, execution, interrupt, reports, writes: dispatches } = await openTurn(t);
    const controllers = abort.map(() => new AbortController());
    const callers = controllers.map(({ signal }) => interrupt(signal));
    await waitUntil(() => dispatches().length > 0, 'interrupt to be sent');
    controllers.forEach((controller, index) => { if (abort[index]) controller.abort(); });
    const departed = callers.filter((_, index) => abort[index]);
    assert.deepEqual(await settleWithin(Promise.all(departed), 'the aborted callers'), departed.map(() => ({ status: 'accepted' })));
    assert.deepEqual(reports, []);
    assert.equal(dispatches().length, 1);
    const id = dispatches()[0]!;
    if (ending === 'exit') {
      const closed = new Promise<void>((resolve) => codex.process.once('close', () => resolve()));
      codex.exit(1);
      await closed;
    } else {
      const refused = ending === 'refusal';
      const reply = refused
        ? { id, error: noActiveTurn }
        : { id, result: {} };
      codex.push(reply);
      codex.push(completed(refused ? 'completed' : 'interrupted'));
      await readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the native terminal after its RPC reply');
    }
    const receipts = await Promise.all(callers);
    assert.deepEqual(receipts.map((r) => r.status), abort.map((leaves) => !leaves && ending === 'refusal' ? 'failed' : 'accepted'));
    await new Promise<void>(setImmediate);
    assert.deepEqual(reports, abort.every(Boolean) ? [{
      reason: interruptReports[ending],
      operation: 'turn/interrupt',
    }] : []);
  });
}

test('an interrupt sent only to restore the session on close has no departed public caller to report', async (t) => {
  const reasons: string[] = [];
  const codex = await closeHarness(t, { running: { endFirst: true }, holdInterrupt: true, requestTimeoutMs: 150,
    onDiagnostic: (reason) => reasons.push(reason) });
  await applySelection(codex.session, 'approval_policy', 'never');
  const execution = codex.start('close-only');
  await readEventsUntil(execution.outputs, (event) => event.type === 'turn.started', 'the running turn');
  await settleWithin(codex.session.close({ reason: 'shutdown' }), 'session close');
  await waitUntil(() => codex.killed().every(Boolean), 'the process exit');
  assert.equal(codex.sent.filter(({ method }) => method === 'turn/interrupt').length, 1);
  assert.deepEqual(reasons.filter((reason) => reason.startsWith('codex_call_')), []);
});

for (const ending of ['refusal', 'exit'] as const) for (const abort of departures) {
  test(`interrupt during startup with callers leaving ${abort.join(',')} before start ${ending}`, async (t) => {
    const { codex, execution, interrupt, reports, writes } = await openTurn(t, { holdStart: true });
    const terminal = assert.rejects(readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the failed turn'),
      ending === 'exit' ? /process exited/u : /Turn cannot start/u);
    await waitUntil(() => writes('turn/start').length > 0, 'the pending start');
    const controllers = abort.map(() => new AbortController());
    const callers = controllers.map(({ signal }) => interrupt(signal));
    controllers.forEach((controller, index) => { if (abort[index]) controller.abort(); });
    const departed = callers.filter((_, index) => abort[index]);
    assert.deepEqual(await settleWithin(Promise.all(departed), 'the caller(s) to leave before start settles'), departed.map(() => ({ status: 'accepted' })));
    assert.deepEqual(reports, []);
    if (ending === 'exit') codex.exit(1);
    else codex.push({ id: writes('turn/start')[0]!, error: { code: -32600, message: 'Turn cannot start.' } });
    await terminal;
    assert.deepEqual((await Promise.all(callers)).map((result) => result.status), abort.map((left) => left ? 'accepted' : 'failed'));
    await new Promise<void>(setImmediate);
    assert.deepEqual(writes(), []);
    assert.deepEqual(reports, abort.every(Boolean) ? [{ operation: 'turn/interrupt', reason: 'codex_call_not_sent_after_wait' }] : []);
  });
}

const authReports = { acknowledge: 'codex_call_answered_after_wait', refuse: 'codex_call_refused_after_wait', exit: 'codex_call_unanswered_at_exit' } as const;

for (const operation of ['account/logout', 'account/login/cancel'] as const) {
  for (const outcome of ['acknowledge', 'refuse', 'exit'] as const) {
    for (const abort of departures) {
      test(`${operation} with callers leaving ${abort.join(',')} and native outcome ${outcome}`, { timeout: 10_000 }, async (t) => {
        const result = await runAuthCallScenario(t, { operation, outcome, abort });
        assert.equal(result.writes.length, 1);
        assert.deepEqual(result.receipts.filter((_, index) => abort[index]), abort.filter(Boolean).map(() => ({ status: 'accepted' })));
        if (operation === 'account/logout') {
          assert.deepEqual(result.diagnostics.filter((code) => code.startsWith('codex_call_')), abort.every(Boolean) ? [authReports[outcome]] : []);
          return;
        }
        // The sign-in reader still reading receives the attempt's end: `canceled` once Codex acknowledged, and otherwise
        // the end of an attempt Codex left unsettled. The cancel is a separate public write: callers that all left keep
        // one report of its answer.
        assert.deepEqual({ receipts: result.receipts, progress: result.progress, diagnostics: result.diagnostics }, {
          receipts: abort.map((left) => ({ status: left || outcome !== 'acknowledge' ? 'accepted' : 'canceled' })),
          progress: outcome === 'acknowledge' ? ['canceled'] : [],
          diagnostics: abort.every(Boolean) ? [authReports[outcome]] : [],
        });
      });
    }
  }
}

for (const outcome of ['acknowledge', 'refuse', 'exit'] as const) for (const abort of [[], [true], [true, true]] as const) {
  test(`account/login/cancel with the sign-in reader gone, callers leaving ${abort.join(',') || 'none'} and native outcome ${outcome}, reports each settlement once`, { timeout: 10_000 }, async (t) => {
    const result = await runAuthCallScenario(t, { operation: 'account/login/cancel', outcome, abort, startAbort: true });
    // The reader is owed the login's end: Codex's own `account/login/completed` after it acknowledged, or else the
    // cancel's answer, the only evidence of an end left unsettled. Cancel callers that left are owed that answer.
    const end = outcome === 'acknowledge' ? ['codex_login_canceled_after_wait'] : [authReports[outcome]];
    assert.deepEqual(
      { writes: result.writes.length, receipts: result.receipts, progress: result.progress, readerError: result.readerError, diagnostics: result.diagnostics },
      { writes: 1, receipts: abort.map(() => ({ status: 'accepted' })), progress: [], readerError: 'AbortError',
        diagnostics: abort.length > 0 && outcome === 'acknowledge' ? [authReports[outcome], ...end] : end },
    );
  });
}

test('an immediate sign-out retry after a joined refusal sends a fresh logout and receives its answer', async (t) => {
  const method = 'account/logout';
  const first = createScriptedCodexLogin({ hold: [method], refuse: { [method]: { code: -32603, message: 'test-value-0000-refusal' } } });
  const second = createScriptedCodexLogin();
  const { authentication } = await createCodexLoginTestInstance(t, { logins: [first, second] });
  const signOut = () => Promise.resolve(authentication.signOut!({}));
  const initial = signOut();
  await first.received(method);
  const joined = signOut();
  // Retry directly from a caller's receipt, without yielding an event-loop turn for cleanup.
  const retry = joined.then((result) => { assert.equal(result.status, 'failed'); return signOut(); });
  first.answer(method);
  assert.equal((await initial).status, 'failed');
  assert.deepEqual(await retry, { status: 'completed' });
  assert.deepEqual([first.params(method).length, second.params(method).length], [1, 1]);
});

const logoutClosures = [
  { abort: [false, false], afterClose: false }, { abort: [true, false], afterClose: false },
  { abort: [true, true], afterClose: false }, { abort: [false, false], afterClose: true },
] as const;
for (const ending of ['acknowledge', 'refuse'] as const) for (const { abort, afterClose } of logoutClosures) {
  test(`joined logout ${afterClose ? 'after' : 'during'} bounded close with departures ${abort.join(',')} and native ${ending}`, async (t) => {
    const method = 'account/logout';
    const login = createScriptedCodexLogin({ hold: [method],
      ...(ending === 'refuse' ? { refuse: { [method]: { code: -32603, message: 'test-value-0000-refusal' } } } : {}) });
    const diagnostics: string[] = [];
    const { authentication } = await createCodexLoginTestInstance(t, { logins: [login], options: {
      limits: { requestTimeoutMs: 150, terminationGracePeriodMs: 30, terminationKillWaitMs: 30 },
      onDiagnostic(event) { if (event.operation === method) diagnostics.push(event.reasonCode); },
    } });
    const controllers = [new AbortController(), new AbortController()] as const;
    const logout = (signal: AbortSignal) => Promise.resolve(authentication.signOut!({ signal }));
    const first = logout(controllers[0].signal);
    await login.received(method);
    const callers = [first, logout(controllers[1].signal)];
    controllers.forEach((controller, i) => { if (abort[i]) controller.abort(); });
    const departed = callers.filter((_, i) => abort[i]);
    assert.deepEqual(await Promise.all(departed), departed.map(() => ({ status: 'accepted' })));
    const closed = new Promise<void>((resolve) => login.codex.process.once('close', () => resolve()));
    login.codex.ignoreShutdown();
    const answer = () => { login.answer(method); login.codex.exit(0); };
    if (afterClose) {
      try {
        assert.deepEqual(await Promise.all(callers), [{ status: 'accepted' }, { status: 'accepted' }]);
        assert.deepEqual(diagnostics, []);
      } finally { answer(); }
    } else login.codex.process.stdin.once('finish', answer);
    await closed;
    const statuses = (await Promise.all(callers)).map(({ status }) => status);
    assert.equal(login.params(method).length, 1);
    assert.deepEqual(statuses, abort.map((left) => left || afterClose ? 'accepted' : ending === 'acknowledge' ? 'completed' : 'failed'));
    assert.deepEqual(diagnostics, afterClose || abort.every(Boolean) ? [ending === 'acknowledge' ? 'codex_call_answered_after_wait' : 'codex_call_refused_after_wait'] : []);
  });
}

for (const count of [1, 2]) {
  test(`login cancel reconciles the reply after the RPC grace while ${count} public caller(s) still wait`, { timeout: 10_000 }, async (t) => {
    fakeClock(t);
    const method = 'account/login/cancel';
    const login = createScriptedCodexLogin({ hold: [method] });
    const diagnostics: string[] = [];
    const { authentication, read } = await createCodexLoginTestInstance(t, {
      logins: [login],
      options: { limits: { cancelGraceMs: 150 }, onDiagnostic(event) {
        if (event.operation === method) diagnostics.push(event.reasonCode);
      } },
    });
    const attemptId = 'after-rpc-grace';
    const attempt = read(authentication.start({ attemptId, flow: 'browser' }));
    await attempt.untilAwaitingUser();
    const ending = attempt.rest();
    let returned = 0;
    const cancel = () => Promise.resolve(authentication.cancel({ attemptId })).finally(() => { returned++; });
    const callers = [cancel()];
    await login.received(method);
    if (count === 2) callers.push(cancel());
    await delay(205);
    assert.equal(returned, 0);
    login.answer(method);
    const receipts = await Promise.all(callers);
    const progress = (await ending).map(outcome);
    assert.equal(login.params(method).length, 1);
    assert.deepEqual({ diagnostics, receipts, progress }, {
      diagnostics: [], receipts: callers.map(() => ({ status: 'canceled' })), progress: ['canceled'],
    });
  });
}
