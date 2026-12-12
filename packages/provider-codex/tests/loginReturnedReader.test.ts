// ------------------------------------------------------------------------------------------------
//                loginReturnedReader.test.ts - A login's end reaches its reader, or one late report when the reader left, even when a cancel caller received the cancel's result - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { ENTRY_POINTS, lifecyclePeer } from './support/publicLifecycleHarness.js';

/** Codex honors the cancel, the login wins the race, the browser flow fails first (`notFound`), or Codex refuses the cancel. */
type Answer = 'canceled' | 'completed' | 'notFound' | 'refuse';
/** The reader returns or aborts before the cancel, or holds the iterable through Codex's answer and returns it unread before or after the cancel's receipt. */
type Reader = 'returned-before' | 'aborted-before' | 'held-returned-during' | 'held-returned-after' | 'reading';

async function cancelWithReader(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, answer: Answer, readerMode: Reader) {
  const peer = await lifecyclePeer(t, api, release);
  const auth = peer.instance.adapter.authentication;
  assert.ok(auth.kind === 'supported');
  let held: (() => void) | undefined;
  const heldNow = Promise.withResolvers<void>();
  peer.state.hook = (message, native, purpose) => {
    if (purpose !== 'login' || !isCodexAppServerRequest(message) || message.method !== 'account/login/cancel') return false;
    const loginId = String((message.params as { loginId?: unknown } | undefined)?.loginId);
    // Codex's login process takes its shutdown grace: it ignores the end of its input and SIGTERM, and obeys SIGKILL.
    const obey = native.ignoreShutdown();
    const child = native.process as unknown as { kill(signal?: NodeJS.Signals): boolean };
    const send = child.kill.bind(child);
    child.kill = (signal = 'SIGTERM') => { if (signal === 'SIGKILL') obey(); return send(signal); };
    const completed = (success: boolean, error: string | null) => native.push({ method: 'account/login/completed', params: { loginId, success, error } });
    held = () => {
      if (answer === 'canceled') { native.push({ id: message.id, result: { status: 'canceled' } }); completed(false, 'Login was canceled.'); }
      if (answer === 'completed') { completed(true, null); native.push({ id: message.id, result: { status: 'notFound' } }); }
      if (answer === 'notFound') { completed(false, 'Login failed in the browser.'); native.push({ id: message.id, result: { status: 'notFound' } }); }
      if (answer === 'refuse') { native.push({ id: message.id, error: { code: -32603, message: 'Scripted refusal' } }); completed(false, 'Login was canceled.'); }
    };
    heldNow.resolve();
    return true;
  };
  const start = new AbortController();
  const iterator = auth.start({ attemptId: 'returned', flow: 'browser', signal: start.signal })[Symbol.asyncIterator]();
  for (;;) {
    const next = await iterator.next();
    assert.equal(next.done, false);
    if (next.value.kind === 'authentication' && next.value.progress.status === 'awaiting_user') break;
  }
  const progress: string[] = [];
  const reading = readerMode === 'reading' || readerMode === 'aborted-before' ? (async () => {
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        if (next.value.kind === 'authentication') progress.push(next.value.progress.status);
      }
    } catch { /* the reader's own abort */ }
  })() : undefined;
  if (readerMode === 'returned-before') await iterator.return?.();
  if (readerMode === 'aborted-before') start.abort();
  let receivedYet = false;
  const receipt = Promise.resolve(auth.cancel({ attemptId: 'returned', signal: new AbortController().signal })).then((value) => { receivedYet = true; return value; });
  await heldNow.promise;
  await delay(10);
  held!();
  await delay(30);
  if (readerMode === 'held-returned-during') {
    assert.equal(receivedYet, false, 'the cancel caller received its result before the reader returned');
    await iterator.return?.();
  }
  const received = await receipt;
  if (readerMode === 'held-returned-after') { await setImmediate(); await iterator.return?.(); }
  await reading;
  await delay(300);
  await setImmediate();
  return {
    received: received.status, progress,
    reports: [...peer.reports('account/login/cancel').filter((code) => code.startsWith('codex_call_')),
      ...peer.diagnostics.filter(({ reasonCode }) => reasonCode.startsWith('codex_login_')).map(({ reasonCode }) => reasonCode)],
  };
}

const RECEIPT: Record<Answer, string> = { canceled: 'canceled', completed: 'completed', notFound: 'accepted', refuse: 'accepted' };
/** The reader's one late report: a settled end as the login's, an end Codex's answer left unsettled as that answer. */
const LATE: Record<Answer, string> = {
  canceled: 'codex_login_canceled_after_wait', completed: 'codex_login_completed_after_wait',
  notFound: 'codex_call_answered_after_wait', refuse: 'codex_call_refused_after_wait',
};

const LEFT: Record<Exclude<Reader, 'reading'>, string> = {
  'returned-before': 'returned before the cancel', 'aborted-before': 'aborted before the cancel',
  'held-returned-during': "held through Codex's answer, returned unread before the cancel's receipt",
  'held-returned-after': "held through Codex's answer, returned unread after the cancel's receipt",
};

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) for (const answer of ['canceled', 'completed', 'notFound', 'refuse'] as const) {
  for (const readerMode of ['returned-before', 'aborted-before', 'held-returned-during', 'held-returned-after'] as const) {
    test(`${release} ${api}: Codex answers ${answer}; the reader ${LEFT[readerMode]}, the cancel's caller waiting: its receipt, and one report of the login's end`, { timeout: 10_000 }, async (t) => {
      assert.deepEqual(await cancelWithReader(t, api, release, answer, readerMode), { received: RECEIPT[answer], progress: [], reports: [LATE[answer]] });
    });
  }
  test(`${release} ${api}: Codex answers ${answer}; the reader reads through the cancel, whose caller waits: each receives its own, and nothing is reported`, { timeout: 10_000 }, async (t) => {
    const settled = answer === 'canceled' || answer === 'completed';
    assert.deepEqual(await cancelWithReader(t, api, release, answer, 'reading'), { received: RECEIPT[answer], progress: settled ? [answer] : [], reports: [] });
  });
}
