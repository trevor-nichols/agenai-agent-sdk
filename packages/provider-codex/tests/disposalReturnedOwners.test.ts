// ------------------------------------------------------------------------------------------------
//                disposalReturnedOwners.test.ts - A login end the disposal took is reported once the disposal's callers have returned, never held by its own work, on both routes - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { ENTRY_POINTS, lifecyclePeer, settle } from './support/publicLifecycleHarness.js';

/**
 * The instance's disposal joins the attempt as it ends it, and the reader returns only after, so the disposal owns the
 * login's end. Codex never answers the cancel, so the attempt runs through both cancel graces, past the disposal's
 * deadline (requestTimeoutMs plus twice the termination grace and the kill wait), and its end arrives once the disposal
 * returned what it still owes. Codex's real login process answers a cancel at once; this one holds it.
 */
async function endAfterDisposalReturned(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string) {
  const peer = await lifecyclePeer(t, api, release);
  const auth = peer.instance.adapter.authentication;
  assert.ok(auth.kind === 'supported');
  const written = Promise.withResolvers<void>();
  peer.state.hook = (message, _native, purpose) => {
    if (purpose !== 'login' || !isCodexAppServerRequest(message) || message.method !== 'account/login/cancel') return false;
    written.resolve();
    return true;
  };
  const reader = auth.start({ attemptId: 'disposal-returned', flow: 'browser' })[Symbol.asyncIterator]();
  for (;;) {
    const next = await reader.next();
    assert.equal(next.done, false);
    if (next.value.kind === 'authentication' && next.value.progress.status === 'awaiting_user') break;
  }
  const disposing = settle(peer.dispose());
  await settleWithin(written.promise, "the disposal's cancel write");
  await reader.return?.();
  const disposed = await settleWithin(disposing, 'the disposal');
  const atReturn = peer.reports('account/login/cancel').length;
  // The attempt ends after the cancel and completion graces, its process's close and the fresh account read.
  await waitUntil(() => peer.reports('account/login/cancel').length > atReturn, "the login's end", 6_000);
  await delay(100);
  await setImmediate();
  return {
    disposed: 'value' in disposed ? (disposed.value as { kind?: string } | undefined)?.kind ?? 'completed' : (disposed.error as Error).name,
    atReturn, reports: peer.reports('account/login/cancel'),
  };
}

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) {
  // The end Codex left unsettled reports the cancel's own settlement: its process's exit, once the attempt closed it.
  test(`${release} ${api}: a login end the disposal took arrives after the disposal returned at its deadline: one report`, { timeout: 15_000 }, async (t) => {
    assert.deepEqual(await endAfterDisposalReturned(t, api, release), {
      disposed: 'cleanup_owed', atReturn: 0, reports: ['codex_call_unanswered_at_exit'],
    });
  });
}
