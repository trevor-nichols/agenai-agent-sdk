// ------------------------------------------------------------------------------------------------
//                restoreDeadlineReport.test.mjs - A put-back close's deadline left unanswered is reported once when OpenCode answers, as close's own restore report, on both routes and servers (item 7, the 09:45, 09:37 and 12:15 rulings, review 48 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeTurn, until } from './support/harness.js';
import { direct, RECORDED, SESSION_PATH } from './support/lifecycleScene.js';

const LATE = 'opencode_write_settled_unawaited';
const RESTORED_LATE = 'opencode_settings_restored_late';
/** What reports a settlement: a write's own late report, and close's restore outcome. */
const SETTLEMENT = new Set([LATE, RESTORED_LATE, 'opencode_settings_not_restored']);
const sessionID = OPENCODE_TEST_SESSION;
const inbox = (type, inboxID, gate) => ({ ...(gate ? { gate } : {}), event: { type, data: { sessionID, inboxID,
  ...(type === 'session.inbox.enqueued' ? { item: { type: 'user', payload: { text: 'go' } } } : {}) } } });
/** A plan turn OpenCode runs until close's interrupt ends it. */
const PLAN = [inbox('session.inbox.enqueued', 'msg_restore_deadline', 'prompt'), { event: { type: 'session.execution.started', data: { sessionID } } },
  inbox('session.inbox.delivered', 'msg_restore_deadline'),
  { event: { type: 'session.text.started', data: { sessionID, assistantMessageID: 'msg_restore_deadline_text', ordinal: 0 } } },
  { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } }];
const settled = (work) => Promise.resolve(work).then(() => 'resolved', (error) => (error?.name === 'AbortError' ? error.name : error?.reasonCode ?? error?.message));
const open = (raw, kind, scene, options) => raw ? direct(kind, scene, options)
  : kind === 'attached' ? createOpenCodeAttachHarness(scene, { options }) : createOpenCodeHarness(scene, { options });

const CASES = [
  // Close's caller receives its deadline result; OpenCode's answer then settles the restore: close's restore report alone.
  { closer: 'stays', label: 'close\'s caller receives the deadline result: close\'s restore report alone', after: [RESTORED_LATE] },
  // Close's caller left first: one report of close's outcome, whichever of close's writes carries it (09:37).
  { closer: 'leaves', label: 'close\'s caller left before the deadline: one report of close\'s outcome', after: 1 },
  // Disposal's caller waits for close's work and receives the restore's settlement (12:15).
  { closer: 'disposal', label: 'disposal\'s caller waits and receives it: none', after: [] },
];

for (const raw of [false, true]) {
  const route = raw ? 'raw' : 'registry';
  for (const kind of ['attached', 'spawned']) {
    for (const { closer, label, after } of CASES) {
      test(`${route} ${kind}: a restore close's deadline left unanswered, ${label}`, { timeout: 25_000 }, async () => {
        const rows = [];
        const [entered, release] = [Promise.withResolvers(), Promise.withResolvers()];
        let armed = false;
        const fetch = async (url, init) => {
          const answer = await globalThis.fetch(url, init);
          if (!armed || init?.method !== 'POST' || new URL(String(url)).pathname !== `${SESSION_PATH}/agent`) return answer;
          armed = false;
          entered.resolve();
          await release.promise;
          return answer;
        };
        const limits = { serverStartTimeoutMs: 2800, requestTimeoutMs: 1700, closeTimeoutMs: 900, disposeTimeoutMs: 6000 };
        const harness = await open(raw, kind, { ...RECORDED, events: [PLAN] }, { limits, fetch,
          onDiagnostic(row) { rows.push([row.reasonCode, row.operation ?? null]); } });
        let [closing, disposing, draining] = [];
        let before = 0;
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
          await entered.promise;
          if (closer === 'leaves') {
            caller.abort();
            assert.equal(await closing, 'AbortError', 'close\'s caller left at once');
            await delay(1200);
          } else assert.equal(await closing, 'opencode_close_deadline_exceeded', 'close returned at its deadline, the restore owed');
          assert.ok(rows.some(([code]) => code === 'opencode_setting_unconfirmed'), 'the deadline found the restore unconfirmed');
          if (closer === 'disposal') {
            disposing = settled(harness.instance ? harness.instance.dispose() : harness.disposeInstance());
            assert.equal(await Promise.race([disposing, delay(300, 'pending')]), 'pending', 'disposal waits for close\'s work');
          }
          before = rows.length;
          release.resolve();
          if (closer === 'disposal') assert.equal(await disposing, 'resolved');
          else await until(() => rows.slice(before).some(([code]) => SETTLEMENT.has(code)) || rows.slice(0, before).some(([code]) => code === LATE),
            'the restore\'s settlement reported');
          await delay(800);
          await draining;
        } finally {
          release.resolve();
          await Promise.allSettled([closing, disposing]);
          await harness.dispose().catch(() => undefined);
        }
        const late = rows.slice(before).filter(([code]) => SETTLEMENT.has(code));
        if (Array.isArray(after)) assert.deepEqual(late.map(([code]) => code), after, `after OpenCode answered: ${JSON.stringify(late)}`);
        else assert.equal(rows.filter(([code]) => SETTLEMENT.has(code)).length, after, `every settlement report: ${JSON.stringify(rows)}`);
      });
    }
  }
}
