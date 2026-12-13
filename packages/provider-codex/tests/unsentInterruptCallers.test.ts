// ------------------------------------------------------------------------------------------------
//                unsentInterruptCallers.test.ts - An interrupt two callers share is reported unsent only once neither waits, on both routes - Dependencies: publicLifecycleHarness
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
import { acknowledgeTurn, ENTRY_POINTS, lifecyclePeer, settle, startTurn } from './support/publicLifecycleHarness.js';

const LATE = /after_wait|unanswered_at_exit/u;
const brief = (result: unknown) => {
  const { status, error } = result as { status: string; error?: { code?: string } };
  return error?.code ? `${status}:${error.code}` : status;
};

/**
 * Codex answers every request at once. In the step after the `turn/start` write the application interrupts the turn
 * twice, the second call joining the first; the leaving caller's signal aborts, and the session closes. A selection
 * makes a restore due, or none is. Codex then names the turn, and both callers join whichever dispatch interrupts it.
 * - `leaver-first`, `stayer-first`: the order of the two calls; the staying caller passes no signal.
 * - `both-leave`: both callers pass a signal that aborts there.
 */
async function twoCallers(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, restore: boolean, order: 'leaver-first' | 'stayer-first' | 'both-leave') {
  const peer = await lifecyclePeer(t, api, release);
  const session = await peer.open();
  if (restore) await applySelection(session, 'approval_policy', 'never');
  assert.ok(session.interruption.kind === 'supported');
  const interruption = session.interruption;
  let acted: { first: Promise<unknown>; second: Promise<unknown>; closing: ReturnType<typeof settle> } | undefined;
  const actedNow = Promise.withResolvers<void>();
  let started = false;
  peer.state.hook = (message, native) => {
    if (!isCodexAppServerRequest(message) || message.method !== 'turn/start' || started) return false;
    started = true;
    globalThis.setImmediate(() => acknowledgeTurn(message, native));
    queueMicrotask(() => {
      const leaving = new AbortController();
      const call = (signal?: AbortSignal) => Promise.resolve(interruption.interruptTurn({
        turnId: parseAgentTurnId('review-turn'), reason: 'user_requested', ...(signal ? { signal } : {}),
      }));
      const first = call(order === 'stayer-first' ? undefined : leaving.signal);
      const second = call(order === 'leaver-first' ? undefined : leaving.signal);
      leaving.abort();
      acted = { first, second, closing: settle(session.close({ reason: 'shutdown' })) };
      actedNow.resolve();
    });
    return true;
  };
  const reading = settle(Array.fromAsync(startTurn(session).outputs));
  await settleWithin(actedNow.promise, 'the turn/start write');
  const callers = [brief(await settleWithin(acted!.first, 'the first caller')), brief(await settleWithin(acted!.second, 'the second caller'))];
  await settleWithin(acted!.closing, 'the close');
  await settleWithin(reading, 'the reader');
  await delay(250);
  await setImmediate();
  return {
    callers, interruptWrites: peer.writes('turn/interrupt').length,
    late: peer.diagnostics.filter(({ reasonCode }) => LATE.test(reasonCode)).map(({ operation, reasonCode }) => `${operation}:${reasonCode}`),
  };
}

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) for (const restore of [true, false]) {
  // The raw driver's close, with a restore due, makes the dispatch both callers join, and Codex answers it. Otherwise the
  // seal refuses the one dispatch they join: the runtime's stop's for the returned reader on the registry, their own on
  // the raw driver with no restore due.
  const sent = api === 'raw' && restore;
  const stayer = sent ? 'accepted' : 'failed:codex_turn_interrupt_unavailable';
  for (const order of ['leaver-first', 'stayer-first'] as const) {
    test(`${release} ${api}: with ${restore ? 'a restore' : 'no restore'} due, two callers interrupt one turn before Codex names it, the ${order === 'leaver-first' ? 'first leaving and the second' : 'second leaving and the first'} staying: the staying caller receives the interrupt's outcome, nothing reported`, { timeout: 15_000 }, async (t) => {
      assert.deepEqual(await twoCallers(t, api, release, restore, order), {
        callers: order === 'leaver-first' ? ['accepted', stayer] : [stayer, 'accepted'], interruptWrites: sent || api === 'registry' && restore ? 1 : 0, late: [],
      });
    });
  }
  test(`${release} ${api}: with ${restore ? 'a restore' : 'no restore'} due, two callers interrupt one turn before Codex names it and both leave: one report`, { timeout: 15_000 }, async (t) => {
    assert.deepEqual(await twoCallers(t, api, release, restore, 'both-leave'), {
      callers: ['accepted', 'accepted'], interruptWrites: sent || api === 'registry' && restore ? 1 : 0,
      late: [sent ? 'turn/interrupt:codex_call_answered_after_wait' : 'turn/interrupt:codex_call_not_sent_after_wait'],
    });
  });
}
