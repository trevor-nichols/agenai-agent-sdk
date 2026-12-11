// ------------------------------------------------------------------------------------------------
//                jointCleanupOwners.test.mjs - Close and disposal joined to one write are one group of owners: a waiting caller receives it, and it is reported once only when all left (item 7, the 12:15 joint-owner ruling, Cursor's review 55 C)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { OPENCODE_TEST_SESSION, openCodeTurn, until } from './support/harness.js';
import { direct, fetchGate, RECORDED, SESSION_PATH } from './support/lifecycleScene.js';

const LATE = 'opencode_write_settled_unawaited';
const TURN = readOpenCodeRecording('native-turn');
const DELIVERED = TURN.findIndex(({ event }) => event.type === 'session.inbox.delivered');
const INTERRUPTED = { ...readOpenCodeRecording('nested-subagents-interrupt')
  .find(({ event }) => event.type === 'session.execution.interrupted' && event.data.sessionID === OPENCODE_TEST_SESSION), gate: 'interrupt' };
const settled = (work) => Promise.resolve(work).then(() => 'resolved',
  (error) => (error?.name === 'AbortError' ? error.name : error?.reasonCode ?? error?.message));
const promptly = (work) => Promise.race([work, delay(1000, 'pending', { ref: false })]);

/**
 * Close's interrupt, which disposal joins as well (both observe the session's cleanup), its answer held. Close's caller
 * waits or leaves; disposal returns at its short deadline before the answer, or waits for it.
 */
const CASES = [
  { label: 'close\'s caller waits, disposal returns at its deadline', closer: 'waits', disposal: 'deadline', reports: 0 },
  { label: 'close\'s caller leaves, disposal\'s caller waits', closer: 'leaves', disposal: 'waits', reports: 0 },
  { label: 'close\'s caller leaves, disposal returns at its deadline', closer: 'leaves', disposal: 'deadline', reports: 1 },
];

for (const raw of [false, true]) {
  const route = raw ? 'raw' : 'registry';
  for (const { label, closer, disposal, reports } of CASES) {
    test(`${route} attached: ${label}, before OpenCode answers the interrupt both joined: ${reports ? 'one report' : 'none'}`,
      { timeout: 25_000 }, async () => {
        const late = [];
        const gate = fetchGate((path, method) => method === 'POST' && path === `${SESSION_PATH}/interrupt`, { answerFirst: true });
        const limits = { serverStartTimeoutMs: 2800, requestTimeoutMs: 1700, closeTimeoutMs: 6000, disposeTimeoutMs: disposal === 'deadline' ? 500 : 7000 };
        const options = { limits, fetch: gate.fetch, onDiagnostic(row) { if (row.reasonCode === LATE) late.push(row.operation); } };
        const scene = { ...RECORDED, events: [[...TURN.slice(1, DELIVERED + 1), INTERRUPTED]] };
        const harness = raw ? await direct('attached', scene, options) : await createOpenCodeAttachHarness(scene, { options });
        const disposeInstance = () => (raw ? harness.disposeInstance() : harness.instance.dispose());
        let [closing, disposing, draining] = [];
        try {
          const session = await harness.resumeSession();
          const reader = session.startTurn(openCodeTurn('Observe')).outputs[Symbol.asyncIterator]();
          assert.equal((await reader.next()).done, false);
          await until(() => harness.requests().some(({ kind }) => kind === 'delivered'), 'the prompt delivered');
          draining = (async () => { try { for (let next = await reader.next(); !next.done; next = await reader.next()); } catch { /* the turn's end */ } })();
          gate.arm();
          const caller = new AbortController();
          closing = settled(session.close({ reason: 'other', signal: caller.signal }));
          await gate.entered;
          disposing = settled(disposeInstance());
          // The registry's disposal reaches the provider after an await; it has joined before close's caller leaves.
          await delay(100);
          if (closer === 'leaves') {
            caller.abort();
            assert.equal(await promptly(closing), 'AbortError', 'close\'s caller left at once');
          }
          if (disposal === 'deadline') assert.equal(await disposing, 'opencode_instance_dispose_deadline_exceeded');
          else assert.equal(await Promise.race([disposing, delay(300, 'pending')]), 'pending', 'disposal waits for OpenCode\'s answer');
          gate.release();
          assert.equal(await closing, closer === 'waits' ? 'resolved' : 'AbortError');
          if (disposal === 'waits') assert.equal(await disposing, 'resolved');
          if (reports) await until(() => late.length >= reports, 'the one report');
          await delay(500);
          await draining;
        } finally {
          gate.release();
          await Promise.allSettled([closing, disposing]);
          await harness.dispose().catch(() => undefined);
        }
        // One group of owners: a caller still waiting receives the settlement; only when every one of them left first, a
        // deadline return included, is it reported, and then once.
        assert.equal(late.length, reports, `late reports: ${late.join(', ')}`);
      });
  }
}

const sessionID = OPENCODE_TEST_SESSION;
const inbox = (type, inboxID, gate) => ({ ...(gate ? { gate } : {}), event: { type, data: { sessionID, inboxID,
  ...(type === 'session.inbox.enqueued' ? { item: { type: 'user', payload: { text: 'go' } } } : {}) } } });
/** A plan turn OpenCode runs until close's interrupt ends it. */
const PLAN = [inbox('session.inbox.enqueued', 'msg_joint_order', 'prompt'), { event: { type: 'session.execution.started', data: { sessionID } } },
  inbox('session.inbox.delivered', 'msg_joint_order'),
  { event: { type: 'session.text.started', data: { sessionID, assistantMessageID: 'msg_joint_order_text', ordinal: 0 } } },
  { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } }];

// Close's interrupt and its plan restore, both answered by OpenCode and held. Every owner leaves before either answer
// arrives, in either order: close's caller, and disposal at its deadline. One report of close's outcome either way (the
// parent's ruling of 13:35, from the 09:37 and 12:15 rulings).
for (const raw of [false, true]) {
  const route = raw ? 'raw' : 'registry';
  for (const order of ['close\'s caller leaves, then disposal returns at its deadline', 'disposal returns at its deadline, then close\'s caller leaves']) {
    const closerFirst = order.startsWith('close');
    test(`${route} attached: ${order}, before close's interrupt and restore settle: one report of close's outcome`, { timeout: 25_000 }, async () => {
      const late = [];
      const release = Promise.withResolvers();
      const held = { interrupt: Promise.withResolvers(), agent: Promise.withResolvers() };
      let armed = false;
      const fetch = async (url, init) => {
        const which = armed && init?.method === 'POST' ? new URL(String(url)).pathname.slice(SESSION_PATH.length + 1) : undefined;
        const answer = await globalThis.fetch(url, init);
        if (!(which in held)) return answer;
        held[which].resolve();
        await release.promise;
        return answer;
      };
      const limits = { serverStartTimeoutMs: 2800, requestTimeoutMs: 1700, closeTimeoutMs: 6000, disposeTimeoutMs: closerFirst ? 700 : 300 };
      const options = { limits, fetch, onDiagnostic(row) { if (row.reasonCode === LATE) late.push(row.operation); } };
      const scene = { ...RECORDED, events: [PLAN] };
      const harness = raw ? await direct('attached', scene, options) : await createOpenCodeAttachHarness(scene, { options });
      let [closing, disposing, draining] = [];
      try {
        const session = await harness.resumeSession();
        const reader = session.startTurn(openCodeTurn('Plan it', 'plan', 'plan')).outputs[Symbol.asyncIterator]();
        for (let next = await reader.next(); !next.done; next = await reader.next()) {
          if (next.value.kind === 'event' && next.value.event.type === 'item.started') break;
        }
        draining = (async () => { try { for (let next = await reader.next(); !next.done; next = await reader.next()); } catch { /* the turn's end */ } })();
        armed = true;
        const caller = new AbortController();
        closing = settled(session.close({ reason: 'other', signal: caller.signal }));
        await held.interrupt.promise;
        await held.agent.promise;
        disposing = settled(raw ? harness.disposeInstance() : harness.instance.dispose());
        if (closerFirst) await delay(100);
        else assert.equal(await disposing, 'opencode_instance_dispose_deadline_exceeded');
        caller.abort();
        assert.equal(await promptly(closing), 'AbortError', 'close\'s caller left at once');
        assert.equal(await disposing, 'opencode_instance_dispose_deadline_exceeded');
        assert.deepEqual(late, [], 'nothing settled yet');
        release.resolve();
        await until(() => late.length > 0, 'close\'s outcome reported');
        await delay(800);
        await draining;
      } finally {
        release.resolve();
        await Promise.allSettled([closing, disposing]);
        await harness.dispose().catch(() => undefined);
      }
      assert.equal(late.length, 1, `late reports: ${late.join(', ')}`);
      assert.ok(['session.interrupt', 'session.switchAgent'].includes(late[0]), `close's own write carries it: ${late[0]}`);
    });
  }
}
