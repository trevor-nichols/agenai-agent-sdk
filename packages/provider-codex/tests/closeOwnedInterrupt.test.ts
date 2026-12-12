// ------------------------------------------------------------------------------------------------
//                closeOwnedInterrupt.test.ts - A public interrupt is close's once close joined it before its caller left, and otherwise its departed caller's one late report - Dependencies: interruptTurn, publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { providerOutputIterator, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { completed, interruptReports, noActiveTurn, openTurn } from './support/interruptTurn.js';
import { acknowledgeTurn, completeTurn, ENTRY_POINTS, lifecyclePeer, settle, startTurn } from './support/publicLifecycleHarness.js';

// The close is the application's own, which with no restore due only watches the session and never joins the
// interrupt, or the one the runtime runs when the application returns the turn reader after the caller left.
const cleanups = ['session close', 'reader return'] as const;
const endings = ['answer', 'refusal', 'exit'] as const;

// The caller leaves before any close joined its interrupt: its own departure leaves it owed its report.
for (const cleanup of cleanups) for (const ending of endings) {
  const during = cleanup === 'session close' ? 'as a close that only watches the session begins' : 'before its reader returns';
  test(`a public interrupt caller leaves on its own ${during}, then Codex settles with ${ending} while the close still waits: one late report, which the close never takes`, { timeout: 5_000 }, async (t) => {
    const { codex, execution, interrupt, reports, session, writes } = await openTurn(t);
    // Codex outlives its stop until it has settled the interrupt; an exit ends the interrupt with the process itself.
    const release = ending === 'exit' ? undefined : codex.ignoreShutdown();
    t.after(() => { release?.(); codex.exit(0); });
    const closed = new Promise<void>((resolve) => codex.process.once('close', () => resolve()));
    const caller = new AbortController();
    const pending = interrupt(caller.signal);
    await waitUntil(() => writes().length > 0, 'the interrupt write');
    const close = cleanup === 'session close' ? Promise.resolve(session.close({ reason: 'shutdown' })) : undefined;
    let closeReturned = false;
    void close?.finally(() => { closeReturned = true; });
    caller.abort();
    assert.deepEqual(await settleWithin(pending, 'the caller to leave'), { status: 'accepted' });
    const terminal = completed(ending === 'answer' ? 'interrupted' : 'completed');
    const returned = cleanup === 'reader return' ? providerOutputIterator(execution.outputs).return?.() : undefined;
    if (cleanup === 'session close') {
      await new Promise<void>(setImmediate);
      codex.push(terminal);
    }
    if (ending !== 'exit') {
      await waitUntil(() => codex.process.stdin.writableEnded || codex.process.stdin.destroyed, 'stdin EOF');
      assert.deepEqual({ closeReturned, reports }, { closeReturned: false, reports: [] });
      const id = writes()[0]!;
      codex.push(ending === 'answer' ? { id, result: {} } : { id, error: noActiveTurn });
      if (cleanup === 'reader return') codex.push(terminal);
      await new Promise<void>(setImmediate);
      release?.();
      codex.exit(0);
    }
    await settleWithin(closed, 'the peer exit');
    if (cleanup === 'reader return') assert.equal((await returned)?.done, true);
    // The close completes only once Codex's process is gone, and with it every write sent there settled.
    assert.equal(await settleWithin(close ?? session.close({ reason: 'shutdown' }), 'the close'), undefined);
    await new Promise<void>(setImmediate);
    assert.deepEqual({ writes: writes().length, reports }, { writes: 1, reports: [{ reason: interruptReports[ending], operation: 'turn/interrupt' }] });
  });
}

for (const cleanup of cleanups) for (const ending of endings) {
  test(`a public interrupt caller leaves during ${cleanup}, whose close returns owed in Codex's shutdown grace, then Codex settles with ${ending}: one late report`, { timeout: 5_000 }, async (t) => {
    const { codex, execution, interrupt, reports, session, writes } = await openTurn(t, {
      limits: { requestTimeoutMs: 150, terminationGracePeriodMs: 400, terminationKillWaitMs: 30 },
    });
    // Codex takes its whole grace: it ignores the end of its input and SIGTERM, and only SIGKILL ends it.
    const obey = codex.ignoreShutdown();
    const child = codex.process as unknown as { kill(signal?: NodeJS.Signals): boolean };
    const send = child.kill.bind(child);
    child.kill = (signal = 'SIGTERM') => {
      if (signal === 'SIGKILL') obey();
      return send(signal);
    };
    t.after(() => { obey(); codex.exit(0); });
    const closed = new Promise<void>((resolve) => codex.process.once('close', () => resolve()));
    const caller = new AbortController();
    const pending = interrupt(caller.signal);
    await waitUntil(() => writes().length > 0, 'the interrupt write');
    const close = cleanup === 'session close' ? session.close({ reason: 'shutdown' }) : undefined;
    caller.abort();
    assert.deepEqual(await settleWithin(pending, 'the caller to leave'), { status: 'accepted' });
    if (close) assert.equal((await settleWithin(close, 'the bounded close'))?.kind, 'cleanup_owed');
    else {
      assert.equal((await providerOutputIterator(execution.outputs).return?.())?.done, true);
      await waitUntil(() => codex.process.stdin.writableEnded || codex.process.stdin.destroyed, 'the runtime close to stop Codex');
      // The runtime's own close returns at the same 150 ms deadline, inside Codex's 400 ms grace.
      await new Promise((resolve) => { setTimeout(resolve, 250); });
    }
    assert.deepEqual(reports, []);
    const id = writes()[0]!;
    if (ending === 'exit') codex.exit(0);
    else codex.push(ending === 'answer' ? { id, result: {} } : { id, error: noActiveTurn });
    await waitUntil(() => reports.length > 0, 'the late report');
    obey();
    codex.exit(0);
    await settleWithin(closed, 'the peer exit');
    assert.equal(await settleWithin(session.close({ reason: 'shutdown' }), 'the close retried after the exit'), undefined);
    await new Promise<void>(setImmediate);
    assert.deepEqual({ writes: writes().length, reports }, { writes: 1, reports: [{ reason: interruptReports[ending], operation: 'turn/interrupt' }] });
  });
}

/**
 * A restore is due, so the close interrupts the running turn before restoring, joining the public interrupt already
 * in flight as its own. Its caller then leaves, and Codex settles that interrupt while the close still waits.
 */
async function joinedByClose(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, ending: (typeof endings)[number]) {
  const peer = await lifecyclePeer(t, api, release);
  const session = await peer.open();
  await applySelection(session, 'approval_policy', 'never');
  let settleInterrupt: (() => void) | undefined;
  const held = Promise.withResolvers<void>();
  const turnStarted = Promise.withResolvers<void>();
  peer.state.hook = (message, native) => {
    if (!isCodexAppServerRequest(message)) return false;
    if (message.method === 'turn/start') { acknowledgeTurn(message, native); turnStarted.resolve(); return true; }
    // A refused interrupt is the close's to send again, which the peer then answers.
    if (message.method !== 'turn/interrupt' || settleInterrupt) return false;
    settleInterrupt = () => {
      if (ending === 'exit') { native.exit(0); return; }
      native.push(ending === 'answer' ? { id: message.id, result: {} } : { id: message.id, error: noActiveTurn });
      if (ending === 'answer') completeTurn(native, 'interrupted');
    };
    held.resolve();
    return true;
  };
  const reading = settle(Array.fromAsync(startTurn(session).outputs));
  await turnStarted.promise;
  await delay(20);
  assert.ok(session.interruption.kind === 'supported');
  const caller = new AbortController();
  const pending = Promise.resolve(session.interruption.interruptTurn({ turnId: parseAgentTurnId('review-turn'), signal: caller.signal, reason: 'user_requested' }));
  await held.promise;
  const closing = settle(session.close({ reason: 'shutdown' }));
  // The close reaches its seal and joins the interrupt in flight; only then does the interrupt's caller leave.
  await delay(20);
  caller.abort();
  const left = await pending;
  settleInterrupt!();
  const closed = await closing;
  await reading;
  await delay(100);
  return { left, closed: 'value' in closed ? closed.value : (closed.error as Error).name, reports: peer.reports('turn/interrupt') };
}

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) for (const ending of endings) {
  test(`${release} ${api}: a public interrupt the close joined as its own before its caller left, settled by Codex with ${ending} while the close still waits: nothing reported, and the close completes`, { timeout: 10_000 }, async (t) => {
    assert.deepEqual(await joinedByClose(t, api, release, ending), { left: { status: 'accepted' }, closed: undefined, reports: [] });
  });
}
