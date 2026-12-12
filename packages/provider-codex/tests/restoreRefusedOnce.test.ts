// ------------------------------------------------------------------------------------------------
//                restoreRefusedOnce.test.ts - Close's restore Codex refuses is reported once, as close's own report, whoever owns it, on both routes - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { acknowledgeTurn, ENTRY_POINTS, lifecyclePeer, settle, startTurn } from './support/publicLifecycleHarness.js';

type Api = (typeof ENTRY_POINTS)[number];
const LATE = /after_wait|unanswered_at_exit|codex_settings_(?:restored|not_restored|restore_unconfirmed)$/u;
const outcome = (settled: { value?: unknown; error?: unknown }) => 'error' in settled && settled.error !== undefined
  ? (settled.error as Error).name : (settled.value as { kind?: string } | undefined)?.kind ?? 'completed';

/**
 * Close's restore is held until the steps have run, 15 ms apart, then Codex refuses it. Each step is a word:
 * `close2` a second close with its own signal; `dispose`; `leave1` and `leave2` a close's caller aborts; `deadline` waits
 * for the first close's return at its deadline (300 ms); `disposed` waits for the disposal's return at its own.
 */
async function refusedRestore(t: test.TestContext, api: Api, release: string, steps: readonly string[]) {
  const peer = await lifecyclePeer(t, api, release, { requestTimeoutMs: 300 });
  const session = await peer.open();
  await applySelection(session, 'approval_policy', 'never');
  let refuseRestore: (() => void) | undefined;
  const restoreHeld = Promise.withResolvers<void>();
  const turnStarted = Promise.withResolvers<void>();
  peer.state.hook = (message, native) => {
    if (!isCodexAppServerRequest(message)) return false;
    if (message.method === 'turn/start') { acknowledgeTurn(message, native); turnStarted.resolve(); return true; }
    if (message.method === 'thread/settings/update' && !refuseRestore) {
      // Codex's process outlives its stop until it has answered.
      const obey = native.ignoreShutdown();
      refuseRestore = () => { native.push({ id: message.id, error: { code: -32603, message: 'test refusal' } }); obey(); };
      restoreHeld.resolve();
      return true;
    }
    return false;
  };
  const reading = settle((async () => { for await (const _ of startTurn(session).outputs) { /* reading */ } })());
  await settleWithin(turnStarted.promise, 'the turn/start write');
  await delay(20);
  const first = new AbortController();
  const second = new AbortController();
  const firstClose = settle(session.close({ reason: 'shutdown', signal: first.signal }));
  await settleWithin(restoreHeld.promise, "close's restore");
  let secondClose: ReturnType<typeof settle> | undefined;
  let disposal: ReturnType<typeof settle> | undefined;
  const seen: string[] = [];
  for (const step of steps) {
    if (step === 'close2') secondClose = settle(session.close({ reason: 'shutdown', signal: second.signal }));
    if (step === 'dispose') disposal = settle(peer.dispose());
    if (step === 'leave1') first.abort();
    if (step === 'leave2') second.abort();
    if (step === 'deadline') seen.push(`close1:${outcome(await settleWithin(firstClose, 'the first close'))}`);
    if (step === 'disposed') seen.push(`disposal:${outcome(await settleWithin(disposal!, 'the disposal'))}`);
    await delay(15);
  }
  const atRefusal = peer.diagnostics.length;
  refuseRestore!();
  await delay(60);
  const results = [`close1:${outcome(await settleWithin(firstClose, 'the first close'))}`];
  if (secondClose) results.push(`close2:${outcome(await settleWithin(secondClose, 'the second close'))}`);
  if (disposal) results.push(`disposal:${outcome(await settleWithin(disposal, 'the disposal'))}`);
  await settleWithin(reading, 'the reader');
  await delay(300);
  await setImmediate();
  const reasons = (from: number, to?: number) => peer.diagnostics.slice(from, to).filter(({ reasonCode }) => LATE.test(reasonCode))
    .map(({ operation, reasonCode }) => `${operation ?? '-'}:${reasonCode}`);
  return { seen, results, beforeRefusal: reasons(0, atRefusal), afterRefusal: reasons(atRefusal) };
}

const NOT_RESTORED = '-:codex_settings_not_restored';
const UNCONFIRMED = '-:codex_settings_restore_unconfirmed';

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) {
  // A departing close caller: the raw driver returns what is still owed, the registry rejects with its own reason.
  const left = (close: string) => `${close}:${api === 'raw' ? 'cleanup_owed' : 'AbortError'}`;
  const atDeadline = 'close1:cleanup_owed';
  const cases: readonly (readonly [readonly string[], string, { seen?: string[]; results: string[]; beforeRefusal?: string[]; afterRefusal: string[] }])[] = [
    // Within the first close's deadline: close reports the setting it could not return, and the call adds nothing.
    [['close2', 'leave1', 'leave2'], 'every close caller left', { results: [left('close1'), left('close2')], afterRefusal: [NOT_RESTORED] }],
    [['close2', 'leave2', 'leave1'], 'every close caller left, the second first', { results: [left('close1'), left('close2')], afterRefusal: [NOT_RESTORED] }],
    [['leave1', 'close2', 'leave2'], 'the second close came and left after the first caller', { results: [left('close1'), left('close2')], afterRefusal: [NOT_RESTORED] }],
    [['close2', 'leave1'], 'the second close still waits', { results: [left('close1'), 'close2:completed'], afterRefusal: [NOT_RESTORED] }],
    [['leave1', 'close2'], 'a second close waits, called after the first caller left', { results: [left('close1'), 'close2:completed'], afterRefusal: [NOT_RESTORED] }],
    [['close2', 'dispose', 'leave1', 'leave2'], 'the disposal still waits', { results: [left('close1'), left('close2'), 'disposal:completed'], afterRefusal: [NOT_RESTORED] }],
    [['leave1', 'dispose', 'close2', 'leave2'], 'the disposal still waits, joined between them', { results: [left('close1'), left('close2'), 'disposal:completed'], afterRefusal: [NOT_RESTORED] }],
    // After the first close's deadline: its late report replaces the call's, and nothing is reported while an owner waits.
    [['deadline', 'close2'], 'a second close waits past the deadline', { seen: [atDeadline], results: [atDeadline, 'close2:completed'], beforeRefusal: [UNCONFIRMED], afterRefusal: [] }],
    [['deadline', 'close2', 'leave2'], 'the second close left too', { seen: [atDeadline], results: [atDeadline, left('close2')], beforeRefusal: [UNCONFIRMED], afterRefusal: [NOT_RESTORED] }],
    [['dispose', 'deadline', 'disposed'], 'close and the disposal both returned', { seen: [atDeadline, 'disposal:cleanup_owed'], results: [atDeadline, 'disposal:cleanup_owed'], beforeRefusal: [UNCONFIRMED], afterRefusal: [NOT_RESTORED] }],
    [['dispose', 'deadline', 'close2'], 'the disposal and a second close wait', { seen: [atDeadline], results: [atDeadline, 'close2:completed', 'disposal:completed'], beforeRefusal: [UNCONFIRMED], afterRefusal: [] }],
    [['dispose', 'deadline', 'close2', 'leave2'], 'the disposal waits, the second close left', { seen: [atDeadline], results: [atDeadline, left('close2'), 'disposal:completed'], beforeRefusal: [UNCONFIRMED], afterRefusal: [] }],
  ];
  for (const [steps, what, expected] of cases) {
    test(`${release} ${api}: Codex refuses close's held restore after ${steps.join(', ')} (${what}): ${expected.afterRefusal.length ? 'one report, close\'s' : 'nothing reported'}`, { timeout: 25_000 }, async (t) => {
      assert.deepEqual(await refusedRestore(t, api, release, steps), { seen: [], beforeRefusal: [], ...expected });
    });
  }
}
