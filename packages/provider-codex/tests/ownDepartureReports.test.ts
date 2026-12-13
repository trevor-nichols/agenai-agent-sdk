// ------------------------------------------------------------------------------------------------
//                ownDepartureReports.test.ts - A write whose caller left on its own keeps its one late report through any close or disposal, on both routes - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { acknowledgeTurn, ENTRY_POINTS, lifecyclePeer, settle, startTurn, threadId } from './support/publicLifecycleHarness.js';

/** The write: a turn's prompt, whose reader returns, or a compaction, whose caller aborts with its own reason. */
type Work = 'turn' | 'compaction';
/** The write's own caller leaves before Codex answers, or still waits when the close begins. */
type Own = 'leaves' | 'waits';
/** What follows: nothing (on the registry a returned reader makes the runtime close the session), a close whose caller stays or leaves, or disposal. */
type After = 'nothing' | 'close-stays' | 'close-leaves' | 'dispose';
/** Codex answers once the provider first signals its process, which ignores the stop until SIGKILL, or never: the exit settles it. */
type Answer = 'answers' | 'never';

const ANSWERED = 'codex_call_answered_after_wait';
const AT_EXIT = 'codex_call_unanswered_at_exit';

async function depart(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, work: Work, own: Own, after: After, answerMode: Answer) {
  const peer = await lifecyclePeer(t, api, release);
  const session = await peer.open();
  const method = work === 'compaction' ? 'thread/compact/start' : 'turn/start';
  let answer: (() => void) | undefined;
  const taken = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const fire = () => {
    if (!answer || answerMode === 'never') return;
    const now = answer;
    answer = undefined;
    now();
    answered.resolve();
  };
  peer.state.hook = (message, native) => {
    if (!isCodexAppServerRequest(message) || message.method !== method) return false;
    const obey = native.ignoreShutdown();
    const child = native.process as unknown as { kill(signal?: NodeJS.Signals): boolean };
    const send = child.kill.bind(child);
    child.kill = (signal = 'SIGTERM') => {
      if (signal === 'SIGKILL') obey();
      else void setImmediate().then(fire);
      return send(signal);
    };
    answer = work === 'compaction'
      ? () => {
        native.push({ id: message.id, result: {} });
        native.push({ method: 'turn/started', params: { threadId, turn: { id: 'compaction-turn', items: [], status: 'inProgress' } } });
      }
      : () => acknowledgeTurn(message, native);
    taken.resolve();
    return true;
  };
  const ownSignal = new AbortController();
  let leave: () => Promise<unknown>;
  let ownResult: Promise<unknown>;
  if (work === 'compaction') {
    assert.ok(session.operations.kind === 'supported');
    ownResult = settle(session.operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId(`own-${api}`), operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('own'), signal: ownSignal.signal,
    }));
    leave = async () => { ownSignal.abort(); };
  } else {
    const iterator = (await startTurn(session)).outputs[Symbol.asyncIterator]();
    ownResult = settle((async () => { for (;;) if ((await iterator.next()).done) return; })());
    leave = () => Promise.resolve(iterator.return?.(undefined));
  }
  await taken.promise;
  await delay(20);
  if (own === 'leaves') await leave();
  await delay(10);
  let closed: Promise<unknown> = Promise.resolve();
  if (after === 'close-stays' || after === 'close-leaves') {
    const closeSignal = new AbortController();
    closed = settle(session.close({ reason: 'other', signal: closeSignal.signal }));
    if (after === 'close-leaves') { await delay(15); closeSignal.abort(); }
  }
  if (after === 'dispose') closed = Promise.resolve(peer.dispose());
  await Promise.race([answered.promise, delay(250)]);
  fire();
  await closed;
  await ownResult;
  await delay(300);
  await setImmediate();
  return peer.reports(method);
}

/** Exactly one report for a caller who left on its own; for a caller close stopped while it waited, close's callers decide. */
function expected(api: (typeof ENTRY_POINTS)[number], own: Own, after: After, answerMode: Answer): string[] {
  const report = answerMode === 'answers' ? ANSWERED : AT_EXIT;
  if (own === 'leaves') return [report];
  // A raw caller close never stopped receives Codex's answer, or the exit, itself.
  return after === 'close-leaves' && api === 'registry' ? [report] : [];
}

const departures: readonly (readonly [Work, After])[] = [
  ['turn', 'nothing'], ['turn', 'close-stays'], ['turn', 'close-leaves'], ['turn', 'dispose'],
  ['compaction', 'nothing'], ['compaction', 'close-stays'], ['compaction', 'close-leaves'], ['compaction', 'dispose'],
];

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) {
  for (const [work, after] of departures) for (const answerMode of ['answers', 'never'] as const) {
    // With nothing stopping its process, a write Codex never answers has not settled yet; disposal settles it below.
    if (after === 'nothing' && answerMode === 'never' && !(work === 'turn' && api === 'registry')) continue;
    const what = after === 'nothing' ? (work === 'turn' && api === 'registry' ? "the runtime's automatic close" : 'nothing') : after;
    test(`${release} ${api}: a ${work} whose caller left on its own, then ${what}, Codex ${answerMode === 'answers' ? 'answering' : 'never answering'}: one late report`, { timeout: 10_000 }, async (t) => {
      assert.deepEqual(await depart(t, api, release, work, 'leaves', after, answerMode), expected(api, 'leaves', after, answerMode));
    });
  }
  for (const work of ['turn', 'compaction'] as const) for (const after of ['close-stays', 'close-leaves'] as const) {
    test(`${release} ${api}: a ${work} whose caller still waited when the close stopped it, close's caller ${after === 'close-stays' ? 'staying: no report' : 'leaving: close decides'}`, { timeout: 10_000 }, async (t) => {
      assert.deepEqual(await depart(t, api, release, work, 'waits', after, 'answers'), expected(api, 'waits', after, 'answers'));
    });
  }
}
