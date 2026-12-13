// ------------------------------------------------------------------------------------------------
//                jointCloseOwners.test.ts - Close's own restore belongs to every close's callers and the disposal's: none is reported while one waits, on both routes - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { acknowledgeTurn, completeTurn, ENTRY_POINTS, lifecyclePeer, settle, startTurn } from './support/publicLifecycleHarness.js';

const LATE = /after_wait|unanswered_at_exit|codex_settings_(?:restored|not_restored|restore_unconfirmed)$/u;
const outcome = (settled: { value?: unknown; error?: unknown }) => 'error' in settled && settled.error !== undefined
  ? (settled.error as Error).name : (settled.value as { kind?: string } | undefined)?.kind ?? 'completed';

/**
 * Close's restore is held until each case's owners have done what it says, then Codex answers it.
 * - `disposal-then-leave`, `leave-then-disposal`: close's caller leaves around the disposal, which still waits.
 * - `leave`: close's caller leaves and nothing else owns the restore.
 * - `second-close`: close returns at its deadline while a second close's caller still waits.
 * - `disposal-waits`: close returns at its deadline while the disposal's caller still waits.
 * - `all-left`: close and disposal both returned at their deadlines.
 */
type Held = 'disposal-then-leave' | 'leave-then-disposal' | 'leave' | 'second-close' | 'disposal-waits' | 'all-left';

async function heldRestore(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, scenario: Held) {
  // Close's deadline is requestTimeoutMs; the disposal's adds twice the termination grace and the kill wait.
  const peer = await lifecyclePeer(t, api, release, { requestTimeoutMs: 300 });
  const session = await peer.open();
  await applySelection(session, 'approval_policy', 'never');
  let answerRestore: (() => void) | undefined;
  const restoreHeld = Promise.withResolvers<void>();
  const turnStarted = Promise.withResolvers<void>();
  peer.state.hook = (message, native) => {
    if (!isCodexAppServerRequest(message)) return false;
    if (message.method === 'turn/start') { acknowledgeTurn(message, native); turnStarted.resolve(); return true; }
    if (message.method === 'thread/settings/update' && !answerRestore) {
      // Codex's process outlives its stop until it has answered.
      const obey = native.ignoreShutdown();
      answerRestore = () => { native.push({ id: message.id, result: {} }); obey(); };
      restoreHeld.resolve();
      return true;
    }
    return false;
  };
  const reading = settle((async () => { for await (const _ of startTurn(session).outputs) { /* reading */ } })());
  await settleWithin(turnStarted.promise, 'the turn/start write');
  await delay(20);
  const closeSignal = new AbortController();
  const firstClose = settle(session.close({ reason: 'shutdown', signal: closeSignal.signal }));
  await settleWithin(restoreHeld.promise, "close's restore");
  let disposal: ReturnType<typeof settle> | undefined;
  let secondClose: ReturnType<typeof settle> | undefined;
  if (scenario === 'disposal-then-leave') { disposal = settle(peer.dispose()); await delay(20); closeSignal.abort(); }
  if (scenario === 'leave-then-disposal') { closeSignal.abort(); await delay(20); disposal = settle(peer.dispose()); }
  if (scenario === 'leave') closeSignal.abort();
  if (scenario === 'second-close') { await delay(150); secondClose = settle(session.close({ reason: 'shutdown' })); }
  if (scenario === 'disposal-waits' || scenario === 'all-left') disposal = settle(peer.dispose());
  const steps = [`close:${outcome(await settleWithin(firstClose, 'the first close'))}`];
  if (scenario === 'all-left') steps.push(`disposal:${outcome(await settleWithin(disposal!, 'the disposal'))}`);
  await delay(20);
  const atAnswer = peer.diagnostics.length;
  answerRestore!();
  await delay(50);
  if (secondClose) steps.push(`second close:${outcome(await settleWithin(secondClose, 'the second close'))}`);
  if (disposal && scenario !== 'all-left') steps.push(`disposal:${outcome(await settleWithin(disposal, 'the disposal'))}`);
  await settleWithin(reading, 'the reader');
  await delay(300);
  await setImmediate();
  const reasons = (from: number, to?: number) => peer.diagnostics.slice(from, to).filter(({ reasonCode }) => LATE.test(reasonCode))
    .map(({ operation, reasonCode }) => `${operation ?? '-'}:${reasonCode}`);
  return { steps, beforeAnswer: reasons(0, atAnswer), afterAnswer: reasons(atAnswer) };
}

/** Nothing held: Codex acknowledges close's interrupt at once, ends the turn 30 ms later, and answers the restore at once. */
async function promptRestore(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, order: 'disposal-then-leave' | 'leave-then-disposal' | 'leave') {
  const peer = await lifecyclePeer(t, api, release);
  const session = await peer.open();
  await applySelection(session, 'approval_policy', 'never');
  let endTurn: (() => void) | undefined;
  const interrupted = Promise.withResolvers<void>();
  const turnStarted = Promise.withResolvers<void>();
  peer.state.hook = (message, native) => {
    if (!isCodexAppServerRequest(message)) return false;
    if (message.method === 'turn/start') { acknowledgeTurn(message, native); turnStarted.resolve(); return true; }
    if (message.method === 'turn/interrupt' && !endTurn) {
      native.push({ id: message.id, result: {} });
      endTurn = () => completeTurn(native, 'interrupted');
      interrupted.resolve();
      return true;
    }
    return false;
  };
  const reading = settle((async () => { for await (const _ of startTurn(session).outputs) { /* reading */ } })());
  await settleWithin(turnStarted.promise, 'the turn/start write');
  await delay(20);
  const closeSignal = new AbortController();
  const closing = settle(session.close({ reason: 'shutdown', signal: closeSignal.signal }));
  await settleWithin(interrupted.promise, "close's interrupt");
  let disposal: ReturnType<typeof settle> | undefined;
  if (order === 'disposal-then-leave') { disposal = settle(peer.dispose()); await delay(10); closeSignal.abort(); }
  else { closeSignal.abort(); await delay(10); if (order === 'leave-then-disposal') disposal = settle(peer.dispose()); }
  const closed = outcome(await settleWithin(closing, 'the close'));
  await delay(20);
  endTurn!();
  const disposed = disposal ? outcome(await settleWithin(disposal, 'the disposal')) : undefined;
  await settleWithin(reading, 'the reader');
  await delay(300);
  await setImmediate();
  return {
    closed, ...(disposed === undefined ? {} : { disposed }), restoreWrites: peer.writes('thread/settings/update').length,
    late: peer.diagnostics.filter(({ reasonCode }) => LATE.test(reasonCode)).map(({ operation, reasonCode }) => `${operation ?? '-'}:${reasonCode}`),
  };
}

const CALL_REPORT = 'thread/settings/update:codex_call_answered_after_wait';
const UNCONFIRMED = '-:codex_settings_restore_unconfirmed';
const RESTORED = '-:codex_settings_restored';

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) {
  // The registry rejects a departing close caller with its own reason; the raw driver returns what is still owed.
  const left = api === 'raw' ? 'close:cleanup_owed' : 'close:AbortError';
  test(`${release} ${api}: the disposal joins the close, then close's caller leaves; Codex answers the held restore while the disposal waits: nothing reported`, { timeout: 20_000 }, async (t) => {
    assert.deepEqual(await heldRestore(t, api, release, 'disposal-then-leave'), { steps: [left, 'disposal:completed'], beforeAnswer: [], afterAnswer: [] });
  });
  test(`${release} ${api}: close's caller leaves, then the disposal joins the close; Codex answers the held restore while the disposal waits: nothing reported`, { timeout: 20_000 }, async (t) => {
    assert.deepEqual(await heldRestore(t, api, release, 'leave-then-disposal'), { steps: [left, 'disposal:completed'], beforeAnswer: [], afterAnswer: [] });
  });
  test(`${release} ${api}: close's caller leaves and nothing else owns the held restore: one report of close's outcome`, { timeout: 20_000 }, async (t) => {
    assert.deepEqual(await heldRestore(t, api, release, 'leave'), { steps: [left], beforeAnswer: [], afterAnswer: [CALL_REPORT] });
  });
  // A raw second close calls the provider's close again and waits; the registry's joins the runtime's attempt, whose
  // deadline returned both callers before Codex answered, so no owner waits there.
  test(`${release} ${api}: close returns at its deadline while a second close was called; Codex then answers the restore: ${api === 'raw' ? 'the second close receives it, nothing reported' : 'both returned at the deadline, one report'}`, { timeout: 20_000 }, async (t) => {
    assert.deepEqual(await heldRestore(t, api, release, 'second-close'), {
      steps: ['close:cleanup_owed', `second close:${api === 'raw' ? 'completed' : 'cleanup_owed'}`],
      beforeAnswer: [UNCONFIRMED], afterAnswer: api === 'raw' ? [] : [RESTORED],
    });
  });
  test(`${release} ${api}: close returns at its deadline while the disposal's caller waits; Codex then answers the restore: nothing reported`, { timeout: 20_000 }, async (t) => {
    assert.deepEqual(await heldRestore(t, api, release, 'disposal-waits'), {
      steps: ['close:cleanup_owed', 'disposal:completed'], beforeAnswer: [UNCONFIRMED], afterAnswer: [],
    });
  });
  test(`${release} ${api}: close and the disposal both returned at their deadlines before Codex answers the restore: one report`, { timeout: 20_000 }, async (t) => {
    assert.deepEqual(await heldRestore(t, api, release, 'all-left'), {
      steps: ['close:cleanup_owed', 'disposal:cleanup_owed'], beforeAnswer: [UNCONFIRMED], afterAnswer: [RESTORED],
    });
  });
  for (const order of ['disposal-then-leave', 'leave-then-disposal', 'leave'] as const) {
    const disposal = order !== 'leave';
    test(`${release} ${api}: with nothing held, close's caller leaves ${disposal ? `${order === 'disposal-then-leave' ? 'after' : 'before'} the disposal joins, which still waits: nothing reported` : 'and nothing else owns the restore: one report'}`, { timeout: 20_000 }, async (t) => {
      assert.deepEqual(await promptRestore(t, api, release, order), {
        closed: api === 'raw' ? 'cleanup_owed' : 'AbortError', ...(disposal ? { disposed: 'completed' } : {}),
        restoreWrites: 1, late: disposal ? [] : [CALL_REPORT],
      });
    });
  }
}
