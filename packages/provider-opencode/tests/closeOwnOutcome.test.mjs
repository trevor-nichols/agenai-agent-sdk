// ------------------------------------------------------------------------------------------------
//                closeOwnOutcome.test.mjs - Close's own writes, an interrupt it joined included, owe a close caller that left one report of close's outcome, on both routes; an interrupt its teardown had yet to join stays its departed caller's (item 7, the 09:37 ruling and the 10:55 clarification, reviews 47 A and 48 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeTurn, until } from './support/harness.js';
import { direct, fetchGate, RECORDED, SESSION_PATH } from './support/lifecycleScene.js';

const LATE = 'opencode_write_settled_unawaited';
const TURN = readOpenCodeRecording('native-turn');
const DELIVERED = TURN.findIndex(({ event }) => event.type === 'session.inbox.delivered');
const INTERRUPTED = { ...readOpenCodeRecording('nested-subagents-interrupt')
  .find(({ event }) => event.type === 'session.execution.interrupted' && event.data.sessionID === OPENCODE_TEST_SESSION), gate: 'interrupt' };
const LIMITS = { serverStartTimeoutMs: 2800, requestTimeoutMs: 1700, closeTimeoutMs: 5000, disposeTimeoutMs: 6000 };
const sessionID = OPENCODE_TEST_SESSION;
const inbox = (type, inboxID, gate) => ({ ...(gate ? { gate } : {}), event: { type, data: { sessionID, inboxID,
  ...(type === 'session.inbox.enqueued' ? { item: { type: 'user', payload: { text: 'go' } } } : {}) } } });
/** A plan turn OpenCode runs until close's interrupt ends it. */
const RUNNING = [inbox('session.inbox.enqueued', 'msg_close_outcome', 'prompt'), { event: { type: 'session.execution.started', data: { sessionID } } },
  inbox('session.inbox.delivered', 'msg_close_outcome'),
  { event: { type: 'session.text.started', data: { sessionID, assistantMessageID: 'msg_close_outcome_text', ordinal: 0 } } },
  { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } }];
const settled = (work) => Promise.resolve(work).then(() => 'resolved', (error) => error?.name);
const open = (raw, kind, scene, options) => raw ? direct(kind, scene, options)
  : kind === 'attached' ? createOpenCodeAttachHarness(scene, { options }) : createOpenCodeHarness(scene, { options });
const agentWrites = (harness) => harness.requests().filter(({ kind, method, path }) => kind === 'request' && method === 'POST'
  && String(path).startsWith(`${SESSION_PATH}/agent`));

for (const raw of [false, true]) {
  const route = raw ? 'raw' : 'registry';
  for (const kind of ['attached', 'spawned']) {
    for (const closer of ['leaves', 'stays']) {
      test(`${route} ${kind}: close's own interrupt and plan restore, close's caller ${closer} before they settle: `
        + `${closer === 'leaves' ? 'one report of close\'s outcome' : 'none'}`, { timeout: 25_000 }, async () => {
        const late = [];
        const gate = fetchGate((path, method) => method === 'POST' && path === `${SESSION_PATH}/interrupt`, { answerFirst: true });
        const harness = await open(raw, kind, { ...RECORDED, events: [RUNNING] }, { limits: LIMITS, fetch: gate.fetch,
          onDiagnostic(row) { if (row.reasonCode === LATE) late.push(row.operation); } });
        let closing;
        let draining;
        try {
          const session = await harness.resumeSession();
          const reader = session.startTurn(openCodeTurn('Plan it', 'plan', 'plan')).outputs[Symbol.asyncIterator]();
          for (let next = await reader.next(); !next.done; next = await reader.next()) {
            if (next.value.kind === 'event' && next.value.event.type === 'item.started') break;
          }
          draining = (async () => { try { for (let next = await reader.next(); !next.done; next = await reader.next()); } catch { /* the turn's end */ } })();
          assert.equal(agentWrites(harness).length, 1, 'the plan turn switched OpenCode to plan mode');
          gate.arm();
          const controller = new AbortController();
          closing = settled(session.close({ reason: 'other', signal: controller.signal }));
          await gate.entered;
          if (closer === 'leaves') {
            controller.abort();
            assert.equal(await Promise.race([closing, delay(1000, 'pending')]), 'AbortError', 'close\'s caller left at once');
          }
          gate.release();
          await closing;
          await until(() => agentWrites(harness).length >= 2, 'close put plan mode back');
          if (closer === 'leaves') await until(() => late.length > 0, 'close\'s outcome reported');
          await delay(500);
          await draining;
        } finally {
          gate.release();
          await closing;
          await harness.dispose();
        }
        // Close's interrupt, restore and other cleanup are close's own writes: a caller that left is owed one report of
        // close's outcome, carried by whichever of them settles first, and a caller that stays receives close's result.
        assert.equal(late.length, closer === 'leaves' ? 1 : 0, `late reports: ${late.join(', ')}`);
      });

      // The departure moment decides (10:55): close joined the application's interrupt before its caller left. On a spawned
      // server close stops OpenCode and is done before the interrupt's caller could leave.
      if (kind === 'spawned') continue;
      test(`${route} ${kind}: an interrupt close joined before its caller left is close's own, close's caller ${closer}: `
        + `${closer === 'leaves' ? 'one report of close\'s outcome' : 'none'}`, { timeout: 25_000 }, async () => {
        const late = [];
        const gate = fetchGate((path, method) => method === 'POST' && path === `${SESSION_PATH}/interrupt`, { answerFirst: true });
        const harness = await open(raw, kind, { ...RECORDED, events: [[...TURN.slice(1, DELIVERED + 1), INTERRUPTED]], interruptSettleMs: 600 },
          { limits: LIMITS, fetch: gate.fetch, onDiagnostic(row) { if (row.reasonCode === LATE) late.push(row.operation); } });
        let closing;
        let reader;
        try {
          const session = await harness.resumeSession();
          const command = openCodeTurn('Observe');
          reader = session.startTurn(command).outputs[Symbol.asyncIterator]();
          assert.equal((await reader.next()).done, false);
          await until(() => harness.requests().some(({ kind: entry }) => entry === 'delivered'), 'the prompt delivered');
          gate.arm();
          const caller = new AbortController();
          const interrupting = Promise.resolve(session.interruption.interruptTurn({ turnId: command.turnId, reason: 'user_requested',
            signal: caller.signal })).then((result) => result.status, (error) => error?.name);
          await gate.entered;
          const controller = new AbortController();
          closing = settled(session.close({ reason: 'other', signal: controller.signal }));
          await delay(150);
          caller.abort();
          assert.equal(await Promise.race([interrupting, delay(1000, 'pending')]), 'accepted', 'the interrupt\'s caller left at once');
          if (closer === 'leaves') {
            controller.abort();
            assert.equal(await Promise.race([closing, delay(1000, 'pending')]), 'AbortError', 'close\'s caller left at once');
          }
          gate.release();
          await closing;
          if (closer === 'leaves') await until(() => late.length > 0, 'close\'s outcome reported');
          await delay(500);
        } finally {
          gate.release();
          await closing;
          await reader?.return?.();
          await harness.dispose();
        }
        assert.equal(late.length, closer === 'leaves' ? 1 : 0, `late reports: ${late.join(', ')}`);
      });
    }

    // Before close's or disposal's teardown joins the interrupt (on an attached server after its active-session read, on
    // a spawned one never while it holds no settings change), its caller's departure is its own: one report (10:55).
    const cleanups = raw ? ['close', 'disposal'] : ['close', 'disposal', 'return'];
    for (const cleanup of cleanups) {
      for (const hops of cleanup === 'return' ? [0, 1, 3] : [0, 3]) {
        test(`${route} ${kind}: an interrupt caller leaving ${hops} hops after ${cleanup === 'return' ? 'the reader\'s return() starts the registry\'s close'
          : `${cleanup} began`}, before its teardown joined the interrupt, keeps its one report`, { timeout: 25_000 }, async () => {
          const late = [];
          const [posted, release] = [Promise.withResolvers(), Promise.withResolvers()];
          let armed = false;
          const fetch = async (url, init) => {
            if (!armed || init?.method !== 'POST' || new URL(String(url)).pathname !== `${SESSION_PATH}/interrupt`) return globalThis.fetch(url, init);
            armed = false;
            const answer = await globalThis.fetch(url, init);
            posted.resolve();
            // OpenCode answered. Close and disposal: its answer held until the caller left; the registry's close: nothing
            // held, the answer 60 ms on its way, as from a remote attached server (review 47 A's latency).
            await (cleanup === 'return' ? delay(60) : release.promise);
            return answer;
          };
          const harness = await open(raw, kind, { ...RECORDED, events: [[...TURN.slice(1, DELIVERED + 1), INTERRUPTED]], interruptSettleMs: 900 },
            { limits: LIMITS, fetch, onDiagnostic(row) { if (row.reasonCode === LATE) late.push(row.operation); } });
          let [cleaning, reader] = [Promise.resolve()];
          try {
            const session = await harness.resumeSession();
            const command = openCodeTurn('Observe');
            reader = session.startTurn(command).outputs[Symbol.asyncIterator]();
            assert.equal((await reader.next()).done, false);
            await until(() => harness.requests().some(({ kind: entry }) => entry === 'delivered'), 'the prompt delivered');
            armed = true;
            const caller = new AbortController();
            const interrupting = Promise.resolve(session.interruption.interruptTurn({ turnId: command.turnId, reason: 'user_requested',
              signal: caller.signal })).then((result) => result.status, (error) => error?.name);
            await posted.promise;
            cleaning = cleanup === 'close' ? settled(session.close({ reason: 'other', signal: new AbortController().signal }))
              : cleanup === 'disposal' ? settled(harness.instance ? harness.instance.dispose() : harness.disposeInstance()) : settled(reader.return());
            for (let hop = 0; hop < hops; hop += 1) await Promise.resolve();
            caller.abort();
            assert.equal(await Promise.race([interrupting, delay(1000, 'pending')]), 'accepted', 'the interrupt\'s caller left at once');
            release.resolve();
            assert.equal(await cleaning, 'resolved', `${cleanup}'s caller stays and receives its result`);
            await until(() => late.includes('session.interrupt'), 'the departed caller\'s report');
            await delay(400);
          } finally {
            release.resolve();
            await cleaning;
            await reader?.return?.();
            await harness.dispose();
          }
          assert.deepEqual(late, ['session.interrupt']);
        });
      }
    }
  }
}
