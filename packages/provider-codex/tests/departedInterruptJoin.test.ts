// ------------------------------------------------------------------------------------------------
//                departedInterruptJoin.test.ts - An interrupt whose caller left before Codex named the turn is judged at that departure, never as close's, on both routes - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { acknowledgeTurn, completeTurn, ENTRY_POINTS, lifecyclePeer, settle, startTurn } from './support/publicLifecycleHarness.js';

const LATE = /after_wait|unanswered_at_exit/u;
const closeOutcome = (closed: { value?: unknown; error?: unknown }) => 'error' in closed && closed.error !== undefined
  ? (closed.error as Error).name : (closed.value as { kind?: string } | undefined)?.kind ?? 'completed';

/**
 * A selection makes a restore due, so close interrupts the turn itself. The application interrupts the turn while its
 * `turn/start` is on the wire, before Codex names it, and its caller leaves; only then does the session close. Codex
 * then names the turn, the caller's interrupt joins whichever dispatch interrupts it, and Codex answers.
 */
async function leftBeforeNaming(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, leaves: 'before-naming' | 'after-naming', closeCaller: 'stays' | 'leaves') {
  const peer = await lifecyclePeer(t, api, release);
  const session = await peer.open();
  await applySelection(session, 'approval_policy', 'never');
  let ackStart: (() => void) | undefined;
  const startHeld = Promise.withResolvers<void>();
  let answerInterrupt: (() => void) | undefined;
  const interruptHeld = Promise.withResolvers<void>();
  peer.state.hook = (message, native) => {
    if (!isCodexAppServerRequest(message)) return false;
    if (message.method === 'turn/start') { ackStart = () => acknowledgeTurn(message, native); startHeld.resolve(); return true; }
    if (message.method === 'turn/interrupt' && !answerInterrupt) {
      answerInterrupt = () => { native.push({ id: message.id, result: {} }); completeTurn(native, 'interrupted'); };
      interruptHeld.resolve();
      return true;
    }
    return false;
  };
  const reading = settle(Array.fromAsync(startTurn(session).outputs));
  await settleWithin(startHeld.promise, 'the turn/start write');
  await delay(20);
  assert.ok(session.interruption.kind === 'supported');
  const caller = new AbortController();
  const pending = Promise.resolve(session.interruption.interruptTurn({ turnId: parseAgentTurnId('review-turn'), signal: caller.signal, reason: 'user_requested' }));
  await delay(10);
  if (leaves === 'before-naming') caller.abort();
  const closeSignal = new AbortController();
  const closing = settle(session.close({ reason: 'shutdown', signal: closeSignal.signal }));
  await delay(30);
  ackStart!();
  await settleWithin(interruptHeld.promise, 'the turn/interrupt write');
  if (leaves === 'after-naming') { await delay(10); caller.abort(); }
  const left = await settleWithin(pending, 'the interrupt caller');
  await delay(10);
  if (closeCaller === 'leaves') closeSignal.abort();
  answerInterrupt!();
  const closed = await settleWithin(closing, 'the close');
  await settleWithin(reading, 'the reader');
  await delay(250);
  await setImmediate();
  return {
    left, closed: closeOutcome(closed), interruptWrites: peer.writes('turn/interrupt').length,
    late: peer.diagnostics.filter(({ reasonCode }) => LATE.test(reasonCode)).map(({ operation, reasonCode }) => `${operation}:${reasonCode}`),
  };
}

/** Codex answers every request at once; the application interrupts, leaves and closes within one microtask of the start. */
async function leftAtOnce(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, restore: boolean) {
  const peer = await lifecyclePeer(t, api, release);
  const session = await peer.open();
  if (restore) await applySelection(session, 'approval_policy', 'never');
  assert.ok(session.interruption.kind === 'supported');
  const interruption = session.interruption;
  let acted: { pending: Promise<{ status: string }>; closing: ReturnType<typeof settle> } | undefined;
  const actedNow = Promise.withResolvers<void>();
  let started = false;
  peer.state.hook = (message, native) => {
    if (!isCodexAppServerRequest(message) || message.method !== 'turn/start' || started) return false;
    started = true;
    globalThis.setImmediate(() => acknowledgeTurn(message, native));
    queueMicrotask(() => {
      const caller = new AbortController();
      const pending = Promise.resolve(interruption.interruptTurn({ turnId: parseAgentTurnId('review-turn'), signal: caller.signal, reason: 'user_requested' }));
      caller.abort();
      acted = { pending, closing: settle(session.close({ reason: 'shutdown' })) };
      actedNow.resolve();
    });
    return true;
  };
  const reading = settle(Array.fromAsync(startTurn(session).outputs));
  await settleWithin(actedNow.promise, 'the turn/start write');
  const left = await settleWithin(acted!.pending, 'the interrupt caller');
  const closed = await settleWithin(acted!.closing, 'the close');
  await settleWithin(reading, 'the reader');
  await delay(250);
  await setImmediate();
  return {
    left, closed: closeOutcome(closed), interruptWrites: peer.writes('turn/interrupt').length,
    late: peer.diagnostics.filter(({ reasonCode }) => LATE.test(reasonCode)).map(({ operation, reasonCode }) => `${operation}:${reasonCode}`),
  };
}

const RESTORE_REPORT = 'thread/settings/update:codex_call_answered_after_wait';

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) {
  // The raw driver's close makes the dispatch first and the caller's interrupt joins it: Codex's answer is reported for
  // the caller. On the registry the runtime's stop has the reader's teardown dispatch first, which the close's seal
  // refuses: the caller's interrupt is never sent, and that is its one report.
  const own = api === 'raw' ? 'turn/interrupt:codex_call_answered_after_wait' : 'turn/interrupt:codex_call_not_sent_after_wait';
  for (const closeCaller of ['stays', 'leaves'] as const) {
    test(`${release} ${api}: an interrupt caller left before Codex named the turn, then the close joined that interrupt, its caller ${closeCaller === 'stays' ? 'staying' : 'leaving'}: the caller's one report`, { timeout: 15_000 }, async (t) => {
      assert.deepEqual(await leftBeforeNaming(t, api, release, 'before-naming', closeCaller), {
        left: { status: 'accepted' }, interruptWrites: 1,
        closed: closeCaller === 'stays' ? 'completed' : api === 'raw' ? 'cleanup_owed' : 'AbortError',
        // A departed close caller is owed one report of close's own outcome, carried by its restore.
        late: closeCaller === 'stays' ? [own] : [own, RESTORE_REPORT],
      });
    });
  }
  // The control: the caller left only after the close joined its interrupt (raw), or still waited when the seal refused
  // the dispatch it joined (registry), so nothing is reported for it.
  test(`${release} ${api}: an interrupt caller that left only after Codex named the turn and the close joined its interrupt: nothing reported for it`, { timeout: 15_000 }, async (t) => {
    assert.deepEqual(await leftBeforeNaming(t, api, release, 'after-naming', 'stays'), {
      left: api === 'raw' ? { status: 'accepted' } : { status: 'failed', error: {
        category: 'unknown', code: 'codex_turn_interrupt_unavailable', message: 'Codex app-server client is closed.', recovery: { kind: 'unknown' },
      } },
      interruptWrites: 1, closed: 'completed', late: [],
    });
  });
  for (const restore of [true, false]) {
    // With no restore due the close never interrupts, and the seal refuses the caller's interrupt on both routes.
    const report = restore ? own : 'turn/interrupt:codex_call_not_sent_after_wait';
    test(`${release} ${api}: with Codex answering at once and ${restore ? 'a restore' : 'no restore'} due, an interrupt caller that left before Codex named the turn gets one report`, { timeout: 15_000 }, async (t) => {
      assert.deepEqual(await leftAtOnce(t, api, release, restore), {
        left: { status: 'accepted' }, closed: 'completed', interruptWrites: restore ? 1 : 0, late: [report],
      });
    });
  }
}
