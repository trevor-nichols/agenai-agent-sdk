// ------------------------------------------------------------------------------------------------
//                disposalDepartureOrder.test.ts - A disposal receives the answer of a sign-out or login whose caller left after it joined, never the report of one who left before, on both routes - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import type { ScriptedCodexProcess } from '../src/testing/index.js';
import { CODEX_NEWEST_RECORDED_RELEASE } from './support/codexReleases.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { ENTRY_POINTS, lifecyclePeer, settle } from './support/publicLifecycleHarness.js';

/** Whether the instance's disposal joined the write before its caller left, or arrived only after. */
type Order = 'disposal-first' | 'caller-first';

/** Codex's process takes its shutdown grace: it ignores the end of its input and SIGTERM, and obeys SIGKILL. */
function slowShutdown(native: ScriptedCodexProcess): Promise<void> {
  const obey = native.ignoreShutdown();
  const child = native.process as unknown as { kill(signal?: NodeJS.Signals): boolean };
  const send = child.kill.bind(child);
  child.kill = (signal = 'SIGTERM') => { if (signal === 'SIGKILL') obey(); return send(signal); };
  return new Promise((resolve) => native.process.stdin.once('finish', () => resolve()));
}

async function signOutThenDispose(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], order: Order) {
  const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE);
  const auth = peer.instance.adapter.authentication;
  assert.ok(auth.kind === 'supported');
  let answer: (() => void) | undefined;
  let inputEnded: Promise<void> | undefined;
  const written = Promise.withResolvers<void>();
  peer.state.hook = (message, native) => {
    if (!isCodexAppServerRequest(message) || message.method !== 'account/logout') return false;
    inputEnded = slowShutdown(native);
    answer = () => native.push({ id: message.id, result: {} });
    written.resolve();
    return true;
  };
  const caller = new AbortController();
  const signingOut = Promise.resolve(auth.signOut!({ signal: caller.signal }));
  await settleWithin(written.promise, 'the logout write');
  if (order === 'caller-first') caller.abort();
  const disposing = settle(peer.dispose());
  // The disposal closes the sign-out's process once it joined the logout as its own.
  await settleWithin(inputEnded!, "the disposal's close of the sign-out process");
  if (order === 'disposal-first') caller.abort();
  const left = await signingOut;
  answer!();
  await disposing;
  await setImmediate();
  return { left, reports: peer.reports('account/logout') };
}

async function loginThenDispose(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], order: Order) {
  const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE);
  const auth = peer.instance.adapter.authentication;
  assert.ok(auth.kind === 'supported');
  let answer: (() => void) | undefined;
  const canceled = Promise.withResolvers<void>();
  peer.state.hook = (message, native, purpose) => {
    if (purpose !== 'login' || !isCodexAppServerRequest(message) || message.method !== 'account/login/cancel') return false;
    const loginId = String((message.params as { loginId?: unknown } | undefined)?.loginId);
    void slowShutdown(native);
    answer = () => {
      native.push({ id: message.id, result: { status: 'canceled' } });
      native.push({ method: 'account/login/completed', params: { loginId, success: false, error: 'Login was canceled.' } });
    };
    canceled.resolve();
    return true;
  };
  const reader = auth.start({ attemptId: 'disposal-order', flow: 'browser' })[Symbol.asyncIterator]();
  for (;;) {
    const next = await reader.next();
    assert.equal(next.done, false);
    if (next.value.kind === 'authentication' && next.value.progress.status === 'awaiting_user') break;
  }
  let disposing: Promise<unknown>;
  if (order === 'caller-first') {
    // The reader's return ends the attempt; the disposal joins it only after.
    await reader.return?.();
    await settleWithin(canceled.promise, 'the cancel write');
    disposing = settle(peer.dispose());
    await delay(20);
  } else {
    // The disposal joins the attempt as it ends it, which writes the cancel; the reader returns unread after.
    disposing = settle(peer.dispose());
    await settleWithin(canceled.promise, "the disposal's cancel write");
    await reader.return?.();
  }
  answer!();
  await disposing;
  await setImmediate();
  return [...peer.reports('account/login/cancel').filter((code) => code.startsWith('codex_call_')),
    ...peer.diagnostics.filter(({ reasonCode }) => reasonCode.startsWith('codex_login_')).map(({ reasonCode }) => reasonCode)];
}

for (const api of ENTRY_POINTS) {
  test(`${api}: a sign-out caller that leaves after the disposal joined the logout: the disposal receives Codex's answer, and nothing is reported`, { timeout: 10_000 }, async (t) => {
    assert.deepEqual(await signOutThenDispose(t, api, 'disposal-first'), { left: { status: 'accepted' }, reports: [] });
  });
  test(`${api}: a sign-out caller that left before the disposal began: one late report of Codex's answer`, { timeout: 10_000 }, async (t) => {
    assert.deepEqual(await signOutThenDispose(t, api, 'caller-first'), { left: { status: 'accepted' }, reports: ['codex_call_answered_after_wait'] });
  });
  test(`${api}: a login reader that returns after the disposal joined the attempt: the disposal receives Codex's answer, and nothing is reported`, { timeout: 10_000 }, async (t) => {
    assert.deepEqual(await loginThenDispose(t, api, 'disposal-first'), []);
  });
  // The cancel the reader's return starts has no caller of its own; the reader is owed the login's end, which Codex sends.
  test(`${api}: a login reader that returned before the disposal began: one late report of the login's end`, { timeout: 10_000 }, async (t) => {
    assert.deepEqual(await loginThenDispose(t, api, 'caller-first'), ['codex_login_canceled_after_wait']);
  });
}
