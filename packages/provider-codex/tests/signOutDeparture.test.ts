// ------------------------------------------------------------------------------------------------
//                signOutDeparture.test.ts - Codex's answer to a sign-out is observed exactly once, whenever its caller leaves before the receipt, on both routes - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { ENTRY_POINTS, lifecyclePeer } from './support/publicLifecycleHarness.js';

const REPORTS = { acknowledge: 'codex_call_answered_after_wait', refuse: 'codex_call_refused_after_wait' } as const;

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) {
  for (const answer of ['acknowledge', 'refuse'] as const) for (const when of ['waits', 'before-answer', 'after-answer'] as const) {
    test(`${release} ${api}: Codex ${answer}s the logout under its slow shutdown; the caller ${when === 'waits' ? 'waits' : `leaves ${when}`}: observed once`, { timeout: 10_000 }, async (t) => {
      const peer = await lifecyclePeer(t, api, release);
      const auth = peer.instance.adapter.authentication;
      assert.ok(auth.kind === 'supported' && auth.signOut);
      let held: (() => void) | undefined;
      const heldNow = Promise.withResolvers<void>();
      peer.state.hook = (message, native, _purpose, reply) => {
        if (!isCodexAppServerRequest(message) || message.method !== 'account/logout') return false;
        // Codex's sign-out process takes its shutdown grace: it ignores the end of its input and SIGTERM, and obeys SIGKILL.
        const obey = native.ignoreShutdown();
        const child = native.process as unknown as { kill(signal?: NodeJS.Signals): boolean };
        const send = child.kill.bind(child);
        child.kill = (signal = 'SIGTERM') => { if (signal === 'SIGKILL') obey(); return send(signal); };
        held = answer === 'acknowledge' ? reply : () => native.push({ id: message.id, error: { code: -32603, message: 'Scripted refusal' } });
        heldNow.resolve();
        return true;
      };
      const caller = new AbortController();
      const receipt = Promise.resolve(auth.signOut!({ signal: caller.signal }));
      await heldNow.promise;
      if (when === 'before-answer') caller.abort();
      held!();
      await delay(30);
      // The answer settled the logout, and the provider is now closing the sign-out process within its grace.
      const atLeave = peer.reports('account/logout');
      if (when === 'after-answer') caller.abort();
      const { status } = await receipt;
      await delay(400);
      await setImmediate();
      assert.deepEqual({ atLeave, status, reports: peer.reports('account/logout') }, {
        atLeave: when === 'before-answer' ? [REPORTS[answer]] : [],
        status: when !== 'waits' ? 'accepted' : answer === 'acknowledge' ? 'completed' : 'failed',
        reports: when === 'waits' ? [] : [REPORTS[answer]],
      });
    });
  }
}
