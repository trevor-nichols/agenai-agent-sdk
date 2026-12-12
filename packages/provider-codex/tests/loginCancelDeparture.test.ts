// ------------------------------------------------------------------------------------------------
//                loginCancelDeparture.test.ts - Codex's answer to a login cancel, and the login's end, are each observed exactly once, whenever their callers leave before the receipt, on both routes - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { ENTRY_POINTS, lifecyclePeer } from './support/publicLifecycleHarness.js';

/** How Codex answers: it honored the cancel, or the browser flow failed first and no login is pending (`notFound`). */
type Answer = 'canceled' | 'failed-then-notFound';
/** Who waits when Codex answers: the cancel caller (the reader gone), or the sign-in reader (it aborts or returns). */
type Leaver = 'caller' | 'reader-abort' | 'reader-return';
/** When the waiter leaves: before Codex answers, after it but before the provider hands over the receipt, or never. */
type When = 'before-answer' | 'after-answer' | 'stays';
/** What keeps the provider between Codex's answer and the receipt: Codex's shutdown grace, or only the fresh account read. */
type Window = 'slow-shutdown' | 'slow-account-read';

async function cancelDuring(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, answer: Answer, leaver: Leaver, when: When, window: Window) {
  const peer = await lifecyclePeer(t, api, release);
  const auth = peer.instance.adapter.authentication;
  assert.ok(auth.kind === 'supported');
  let held: (() => void) | undefined;
  const heldNow = Promise.withResolvers<void>();
  peer.state.hook = (message, native, purpose, reply) => {
    if (held && window === 'slow-account-read' && purpose === 'probe' && isCodexAppServerRequest(message) && message.method === 'account/read') {
      setTimeout(reply, 150);
      return true;
    }
    if (purpose !== 'login' || !isCodexAppServerRequest(message) || message.method !== 'account/login/cancel') return false;
    const loginId = String((message.params as { loginId?: unknown } | undefined)?.loginId);
    if (window === 'slow-shutdown') {
      // Codex's login process takes its shutdown grace: it ignores the end of its input and SIGTERM, and obeys SIGKILL.
      const obey = native.ignoreShutdown();
      const child = native.process as unknown as { kill(signal?: NodeJS.Signals): boolean };
      const send = child.kill.bind(child);
      child.kill = (signal = 'SIGTERM') => { if (signal === 'SIGKILL') obey(); return send(signal); };
    }
    held = () => {
      if (answer === 'canceled') {
        native.push({ id: message.id, result: { status: 'canceled' } });
        native.push({ method: 'account/login/completed', params: { loginId, success: false, error: 'Login was canceled.' } });
      } else {
        native.push({ method: 'account/login/completed', params: { loginId, success: false, error: 'Login failed in the browser.' } });
        native.push({ id: message.id, result: { status: 'notFound' } });
      }
    };
    heldNow.resolve();
    return true;
  };
  const start = new AbortController();
  const iterator = auth.start({ attemptId: 'departure', flow: 'browser', signal: start.signal })[Symbol.asyncIterator]();
  for (;;) {
    const next = await iterator.next();
    assert.equal(next.done, false);
    if (next.value.kind === 'authentication' && next.value.progress.status === 'awaiting_user') break;
  }
  const progress: string[] = [];
  const reading = leaver === 'reader-return' && when !== 'stays' ? undefined : (async () => {
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) return 'done';
        if (next.value.kind === 'authentication') progress.push(next.value.progress.status);
      }
    } catch (error) { return (error as Error).name; }
  })();
  if (leaver === 'caller') start.abort();
  const caller = new AbortController();
  const receipt = Promise.resolve(auth.cancel({ attemptId: 'departure', signal: caller.signal }));
  await heldNow.promise;
  await delay(10);
  const leave = async () => {
    if (leaver === 'caller') caller.abort();
    if (leaver === 'reader-abort') start.abort();
    if (leaver === 'reader-return') await iterator.return?.();
  };
  // When a reader is the waiter, the cancel caller has left before Codex answers, so only the reader can still wait.
  if (leaver !== 'caller') caller.abort();
  if (when === 'before-answer') await leave();
  held!();
  await delay(30);
  if (when === 'after-answer') await leave();
  const received = await receipt;
  const ended = await reading;
  await delay(400);
  await setImmediate();
  return {
    received, progress, ended,
    reports: peer.reports('account/login/cancel').filter((code) => code.startsWith('codex_call_')),
    login: peer.diagnostics.filter(({ reasonCode }) => reasonCode.startsWith('codex_login_')).map(({ reasonCode }) => reasonCode),
    writes: peer.writes('account/login/cancel').length,
  };
}

/**
 * The start and the cancel are separate public writes, each observed once by its own callers or by one report. A cancel
 * caller that stays receives the cancel's own result, so the reader, gone before the cancel, still gets one report of
 * the login's end; a reader that stays receives that end, so the cancel, whose caller left, gets one report of its
 * answer. Codex sends the login's end as its own event after `canceled`: with both gone, two settlements, two reports.
 */
function expected(answer: Answer, leaver: Leaver, when: When) {
  const canceled = answer === 'canceled';
  const callerStays = leaver === 'caller' && when === 'stays';
  const readerStays = leaver !== 'caller' && when === 'stays';
  return {
    received: { status: callerStays && canceled ? 'canceled' : 'accepted' },
    progress: readerStays && canceled ? ['canceled'] : [],
    ended: readerStays ? 'done' : leaver === 'reader-return' ? undefined : 'AbortError',
    // The cancel's answer, for its departed caller; also the one report of an end Codex left unsettled.
    reports: callerStays && canceled ? [] : ['codex_call_answered_after_wait'],
    login: canceled && !readerStays ? ['codex_login_canceled_after_wait'] : [],
    writes: 1,
  };
}

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) {
  for (const answer of ['failed-then-notFound', 'canceled'] as const) {
    for (const leaver of ['caller', 'reader-abort', 'reader-return'] as const) for (const when of ['before-answer', 'after-answer'] as const) {
      test(`${release} ${api}: Codex answers ${answer} under its slow shutdown; the ${leaver} leaves ${when}: observed once`, { timeout: 10_000 }, async (t) => {
        assert.deepEqual(await cancelDuring(t, api, release, answer, leaver, when, 'slow-shutdown'), expected(answer, leaver, when));
      });
    }
    test(`${release} ${api}: Codex answers ${answer} under its slow shutdown; the cancel caller stays: it receives its result, and the reader, gone before the cancel, gets one report of the login's end`, { timeout: 10_000 }, async (t) => {
      assert.deepEqual(await cancelDuring(t, api, release, answer, 'caller', 'stays', 'slow-shutdown'), expected(answer, 'caller', 'stays'));
    });
    test(`${release} ${api}: Codex answers ${answer} under its slow shutdown; the reader stays: it receives the outcome, and the cancel, whose caller left, gets one report of its answer`, { timeout: 10_000 }, async (t) => {
      assert.deepEqual(await cancelDuring(t, api, release, answer, 'reader-abort', 'stays', 'slow-shutdown'), expected(answer, 'reader-abort', 'stays'));
    });
  }
  for (const leaver of ['caller', 'reader-abort', 'reader-return'] as const) {
    test(`${release} ${api}: Codex answers failed-then-notFound promptly; the ${leaver} leaves during the fresh account read: observed once`, { timeout: 10_000 }, async (t) => {
      assert.deepEqual(await cancelDuring(t, api, release, 'failed-then-notFound', leaver, 'after-answer', 'slow-account-read'),
        expected('failed-then-notFound', leaver, 'after-answer'));
    });
  }
}
