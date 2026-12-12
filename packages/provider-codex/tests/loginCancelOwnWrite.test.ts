// ------------------------------------------------------------------------------------------------
//                loginCancelOwnWrite.test.ts - A login's start and its cancel are separate public writes, each decided by its own callers' departure, on both routes - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import type { ScriptedCodexProcess } from '../src/testing/index.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { ENTRY_POINTS, lifecyclePeer, settle } from './support/publicLifecycleHarness.js';

/** When a caller leaves: before the instance's disposal joins the attempt, after it, or never. */
type When = 'before-disposal' | 'after-disposal' | 'stays';
/** Codex honors the cancel, the login wins the race, or the browser flow failed first and no login is pending. */
type Answer = 'canceled' | 'completed' | 'notFound';

/** Codex's login process takes its shutdown grace: it ignores the end of its input and SIGTERM, and obeys SIGKILL. */
function slowShutdown(native: ScriptedCodexProcess): void {
  const obey = native.ignoreShutdown();
  const child = native.process as unknown as { kill(signal?: NodeJS.Signals): boolean };
  const send = child.kill.bind(child);
  child.kill = (signal = 'SIGTERM') => { if (signal === 'SIGKILL') obey(); return send(signal); };
}

async function cancelingPeer(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, answer: Answer | 'canceled-without-end') {
  const peer = await lifecyclePeer(t, api, release, answer === 'canceled-without-end' ? { signedOut: true } : {});
  const auth = peer.instance.adapter.authentication;
  assert.ok(auth.kind === 'supported');
  let held: (() => void) | undefined;
  const written = Promise.withResolvers<void>();
  peer.state.hook = (message, native, purpose) => {
    if (purpose !== 'login' || !isCodexAppServerRequest(message) || message.method !== 'account/login/cancel') return false;
    const loginId = String((message.params as { loginId?: unknown } | undefined)?.loginId);
    slowShutdown(native);
    const completed = (success: boolean, error: string | null) => native.push({ method: 'account/login/completed', params: { loginId, success, error } });
    held = () => {
      if (answer === 'canceled') { native.push({ id: message.id, result: { status: 'canceled' } }); completed(false, 'Login was canceled.'); }
      if (answer === 'canceled-without-end') native.push({ id: message.id, result: { status: 'canceled' } });
      if (answer === 'completed') { completed(true, null); native.push({ id: message.id, result: { status: 'notFound' } }); }
      if (answer === 'notFound') { completed(false, 'Login failed in the browser.'); native.push({ id: message.id, result: { status: 'notFound' } }); }
    };
    written.resolve();
    return true;
  };
  const reader = auth.start({ attemptId: 'own-write', flow: 'browser' })[Symbol.asyncIterator]();
  for (;;) {
    const next = await reader.next();
    assert.equal(next.done, false);
    if (next.value.kind === 'authentication' && next.value.progress.status === 'awaiting_user') break;
  }
  const cancelSignal = new AbortController();
  const receipt = settle(auth.cancel({ attemptId: 'own-write', signal: cancelSignal.signal }));
  await settleWithin(written.promise, 'the cancel write');
  await delay(10);
  const readThrough = () => settle((async () => {
    const seen: string[] = [];
    for (;;) {
      const next = await reader.next();
      if (next.done) return seen;
      if (next.value.kind === 'authentication') seen.push(next.value.progress.status);
    }
  })());
  const outcome = async (received: Awaited<typeof receipt>, read?: Awaited<ReturnType<typeof readThrough>>) => {
    await delay(300);
    await setImmediate();
    return {
      received: 'value' in received ? (received.value as { status: string }).status : (received.error as Error).name,
      ...(read === undefined ? {} : { read: 'value' in read ? read.value : (read.error as Error).name }),
      cancel: peer.reports('account/login/cancel').filter((code) => code.startsWith('codex_call_')),
      login: peer.diagnostics.filter(({ reasonCode }) => reasonCode.startsWith('codex_login_')).map(({ operation, reasonCode }) => `${operation}:${reasonCode}`),
    };
  };
  return { peer, reader, cancelSignal, receipt, answer: () => held!(), readThrough, outcome };
}

/** Codex answers once both callers have done what the case says: each left around the disposal, or stays. */
async function departures(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, answer: Answer, canceler: When, readerAt: When, dispose: boolean) {
  const run = await cancelingPeer(t, api, release, answer);
  if (canceler === 'before-disposal') run.cancelSignal.abort();
  if (readerAt === 'before-disposal') await run.reader.return?.();
  await delay(10);
  const disposing = dispose ? settle(run.peer.dispose()) : Promise.resolve(undefined);
  await delay(30);
  if (canceler === 'after-disposal') run.cancelSignal.abort();
  if (readerAt === 'after-disposal') await run.reader.return?.();
  await delay(10);
  const reading = readerAt === 'stays' ? run.readThrough() : undefined;
  run.answer();
  const received = await settleWithin(run.receipt, 'the cancel caller');
  const read = reading ? await settleWithin(reading, 'the reader') : undefined;
  await settleWithin(disposing, 'the disposal');
  return run.outcome(received, read);
}

const RECEIPT: Record<Answer, string> = { canceled: 'canceled', completed: 'completed', notFound: 'accepted' };

/**
 * A write whose caller left before any disposal joined it keeps its one report; a disposal that joined first receives
 * it. Codex sends the login's end as its own event, so a settled end and the cancel's answer are two settlements, each
 * reported for its own write. An end left unsettled is known only from the cancel's answer: one report, whoever left.
 */
function expected(answer: Answer, canceler: When, readerAt: When) {
  const settled = answer !== 'notFound';
  const cancelOwed = canceler === 'before-disposal';
  const readerOwed = readerAt === 'before-disposal';
  return {
    received: canceler === 'stays' ? RECEIPT[answer] : 'accepted',
    ...(readerAt === 'stays' ? { read: settled ? [answer] : [] } : {}),
    cancel: cancelOwed || !settled && readerOwed ? ['codex_call_answered_after_wait'] : [],
    login: settled && readerOwed ? [`account/login/cancel:codex_login_${answer}_after_wait`] : [],
  };
}

const CASES: readonly (readonly [When, When, boolean])[] = [
  ['before-disposal', 'after-disposal', true],
  ['before-disposal', 'before-disposal', true],
  ['after-disposal', 'before-disposal', true],
  ['after-disposal', 'after-disposal', true],
  ['before-disposal', 'stays', true],
  ['before-disposal', 'before-disposal', false],
  ['stays', 'before-disposal', false],
  ['before-disposal', 'stays', false],
];

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) {
  for (const answer of ['canceled', 'completed', 'notFound'] as const) for (const [canceler, readerAt, dispose] of CASES) {
    const disposal = dispose ? '' : ', no disposal';
    test(`${release} ${api}: Codex answers ${answer}; the cancel caller ${canceler === 'stays' ? 'stays' : `leaves ${canceler}`}, the reader ${readerAt === 'stays' ? 'reads through' : `returns ${readerAt}`}${disposal}: each write's own report`, { timeout: 10_000 }, async (t) => {
      assert.deepEqual(await departures(t, api, release, answer, canceler, readerAt, dispose), expected(answer, canceler, readerAt));
    });
  }

  // Codex answers the cancel at once, while its caller waits, as it does; that caller leaves during the shutdown grace,
  // before any disposal, and the reader, still held, returns only after the disposal joined the attempt.
  for (const answered of ['while-waiting', 'after-leaving'] as const) for (const dispose of [true, false]) {
    test(`${release} ${api}: Codex answers the cancel ${answered === 'while-waiting' ? 'while its caller waits' : 'after its caller left'}; that caller left before ${dispose ? 'the disposal, and the reader returns after it joined' : 'the reader returned, with no disposal'}: the cancel keeps its report`, { timeout: 10_000 }, async (t) => {
      const run = await cancelingPeer(t, api, release, 'canceled');
      if (answered === 'while-waiting') { run.answer(); await delay(20); }
      run.cancelSignal.abort();
      const received = await settleWithin(run.receipt, 'the cancel caller');
      await delay(10);
      const disposing = dispose ? settle(run.peer.dispose()) : undefined;
      await delay(20);
      await run.reader.return?.();
      if (answered === 'after-leaving') { await delay(10); run.answer(); }
      if (disposing) await settleWithin(disposing, 'the disposal');
      assert.deepEqual(await run.outcome(received), {
        received: 'accepted', cancel: ['codex_call_answered_after_wait'],
        login: dispose ? [] : ['account/login/cancel:codex_login_canceled_after_wait'],
      });
    });
  }

  // Codex's recorded releases always follow a `canceled` answer with `account/login/completed`. Withholding it pins the
  // one case with a single settlement: an end known solely from the cancel's answer.
  test(`${release} ${api}: an end known solely from the cancel's answer, with the reader and the cancel caller both gone before it: one report`, { timeout: 10_000 }, async (t) => {
    const run = await cancelingPeer(t, api, release, 'canceled-without-end');
    run.cancelSignal.abort();
    await run.reader.return?.();
    run.answer();
    const received = await settleWithin(run.receipt, 'the cancel caller');
    // With no reader or cancel caller left, the attempt ends only after the login's completion wait; the disposal,
    // joining after every departure, waits for that end.
    await settleWithin(run.peer.dispose(), 'the disposal');
    assert.deepEqual(await run.outcome(received), {
      received: 'accepted', cancel: ['codex_call_answered_after_wait'], login: [],
    });
  });
  test(`${release} ${api}: an end known solely from the cancel's answer, with only the reader gone: its caller receives it, and the reader gets one report of the login's end`, { timeout: 10_000 }, async (t) => {
    const run = await cancelingPeer(t, api, release, 'canceled-without-end');
    await run.reader.return?.();
    run.answer();
    assert.deepEqual(await run.outcome(await settleWithin(run.receipt, 'the cancel caller')), {
      received: 'canceled', cancel: [], login: ['account/login/cancel:codex_login_canceled_after_wait'],
    });
  });
}
