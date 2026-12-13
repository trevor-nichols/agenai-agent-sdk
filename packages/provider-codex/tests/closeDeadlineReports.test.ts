// ------------------------------------------------------------------------------------------------
//                closeDeadlineReports.test.ts - Close-owned work Codex settles after the close returned its deadline result is reported once, on both routes - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { acknowledgeTurn, completeTurn, ENTRY_POINTS, lifecyclePeer, settle, startTurn } from './support/publicLifecycleHarness.js';

/** The close's own write Codex holds past the close's deadline: its restore, or its interrupt of the running turn. */
type Held = 'thread/settings/update' | 'turn/interrupt';
/** Codex then accepts or refuses it, or its process exits without answering. */
type Answer = 'accepts' | 'refuses' | 'exit';

/** A settlement's report: a call's late outcome, or the close's report of its restore receipt. */
const SETTLEMENT = /after_wait|unanswered_at_exit|codex_settings_(?:restored|not_restored)$/u;

async function afterDeadline(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, method: Held, answerMode: Answer) {
  const peer = await lifecyclePeer(t, api, release, { requestTimeoutMs: 300 });
  const session = await peer.open();
  await applySelection(session, 'approval_policy', 'never');
  let settleHeld: (() => void) | undefined;
  let obey: (() => void) | undefined;
  const heldNow = Promise.withResolvers<void>();
  const turnStarted = Promise.withResolvers<void>();
  peer.state.hook = (message, native) => {
    if (!isCodexAppServerRequest(message)) return false;
    if (message.method === 'turn/start') { acknowledgeTurn(message, native); turnStarted.resolve(); return true; }
    if (message.method !== method || settleHeld) return false;
    // Codex's process ignores the stop until SIGKILL, so it can still answer after the close returned.
    obey = native.ignoreShutdown();
    settleHeld = () => {
      if (answerMode === 'exit') { obey?.(); native.exit(0); return; }
      native.push(answerMode === 'refuses' ? { id: message.id, error: { code: -32600, message: 'refused' } } : { id: message.id, result: {} });
      if (method === 'turn/interrupt') completeTurn(native, 'interrupted');
    };
    heldNow.resolve();
    return true;
  };
  const execution = await startTurn(session);
  const reading = (async () => { try { for await (const _ of execution.outputs) { /* reading */ } } catch { /* the close's stop */ } })();
  await turnStarted.promise;
  await delay(20);
  const closed = await settle(session.close({ reason: 'other' }));
  const atReturn = peer.diagnostics.length;
  await heldNow.promise;
  settleHeld!();
  await delay(250);
  obey?.();
  await reading;
  await delay(300);
  await setImmediate();
  const value = 'value' in closed ? closed.value as { kind?: string; owed?: string[] } | undefined : undefined;
  const reasons = (from: number, to?: number) => peer.diagnostics.slice(from, to).map(({ reasonCode }) => reasonCode);
  return { closed: value?.kind, owed: value?.owed, atReturn: reasons(0, atReturn).filter((reason) => reason.startsWith('codex_settings_')),
    late: reasons(atReturn).filter((reason) => SETTLEMENT.test(reason)) };
}

const RESTORE_OWED = ['codex session close: settings restore receipt'];
const LATE: Record<Answer, string> = { accepts: 'codex_settings_restored', refuses: 'codex_settings_not_restored', exit: 'codex_call_unanswered_at_exit' };
const SETTLES: Record<Answer, string> = { accepts: 'accepts after close returned', refuses: 'refuses after close returned', exit: 'never answers before its exit' };

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) for (const answerMode of ['accepts', 'refuses', 'exit'] as const) {
  test(`${release} ${api}: a restore the close's deadline left unconfirmed, which Codex ${SETTLES[answerMode]}, is reported once`, { timeout: 10_000 }, async (t) => {
    const result = await afterDeadline(t, api, release, 'thread/settings/update', answerMode);
    assert.equal(result.closed, 'cleanup_owed');
    assert.ok(RESTORE_OWED.every((part) => result.owed?.includes(part)), JSON.stringify(result));
    assert.deepEqual({ atReturn: result.atReturn, late: result.late }, { atReturn: ['codex_settings_restore_unconfirmed'], late: [LATE[answerMode]] });
  });
  test(`${release} ${api}: close's own interrupt, settled after the close abandoned its restore at the deadline (${answerMode}), adds no report`, { timeout: 10_000 }, async (t) => {
    const result = await afterDeadline(t, api, release, 'turn/interrupt', answerMode);
    assert.deepEqual(result, { closed: 'cleanup_owed', owed: ['codex session close: process and session home cleanup'], atReturn: ['codex_settings_not_restored'], late: [] });
  });
}
