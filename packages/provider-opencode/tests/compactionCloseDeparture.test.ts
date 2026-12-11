// ------------------------------------------------------------------------------------------------
//                compactionCloseDeparture.test.ts - A compaction open as the session closes completes its item on both routes, and its answer reaches a caller or one report (items 4 and 7, reviews 54 A and 14 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { invoke, rootEvent, start } from './support/compactionHarness.js';
import { createOpenCodeHarness, until } from './support/harness.js';
import { direct, fetchGate, RECORDED, SESSION_PATH } from './support/lifecycleScene.js';

const LATE = 'opencode_write_settled_unawaited';
const LIMITS = { serverStartTimeoutMs: 2800, requestTimeoutMs: 1700, closeTimeoutMs: 2800, disposeTimeoutMs: 3600 };
const item = (output: AgentProviderOutput) => output.kind === 'event' && (output.event.type === 'item.started' || output.event.type === 'item.completed')
  ? [`${output.event.type} ${output.event.payload.itemKind} ${output.event.payload.status}`] : [];
const settled = (work: Promise<unknown>) => work.then(() => 'resolved', (error: Error) => error.name);

for (const raw of [true, false]) {
  for (const mode of ['attached', 'spawned'] as const) {
    for (const caller of ['leaves', 'waits'] as const) {
      for (const opencode of ['holds the compaction', 'ends it at close\'s interrupt'] as const) {
        test(`${raw ? 'raw' : 'registry'} ${mode}: a caller that ${caller}, the session closing while OpenCode ${opencode}, sees the item complete once`, async () => {
          const late: unknown[] = [];
          const drain = opencode === 'holds the compaction' ? [] : [{ ...rootEvent('session.execution.interrupted'), gate: 'interrupt' }];
          const scene = { ...RECORDED, events: [[...start, ...drain]] };
          const options = { limits: LIMITS, onDiagnostic(entry: { reasonCode: string; operation?: string }) {
            if (entry.reasonCode === LATE) late.push(entry.operation);
          } };
          const harness = raw ? await direct(mode, scene, options)
            : mode === 'attached' ? await createOpenCodeAttachHarness(scene, { options }) : await createOpenCodeHarness(scene, { options });
          const items: string[] = [];
          try {
            const session = await harness.resumeSession();
            const signal = new AbortController();
            const operation = settled(invoke(session, (output) => { items.push(...item(output)); }, signal.signal));
            await until(() => items.length > 0, 'the compaction item to start');
            if (caller === 'leaves') {
              signal.abort();
              assert.notEqual(await Promise.race([operation, delay(1000, 'pending')]), 'pending', 'the caller left at once');
            }
            assert.equal(await settled(Promise.resolve(session.close({ reason: 'other' }))), 'resolved');
            assert.notEqual(await Promise.race([operation, delay(5000, 'pending')]), 'pending');
            await delay(300);
          } finally {
            await harness.dispose();
          }
          assert.deepEqual(items, ['item.started context_compaction in_progress', 'item.completed context_compaction canceled']);
          // OpenCode accepted the compaction while its caller waited; an output is not the operation's result. A caller that
          // leaves first is owed that answer once. One that waits receives a result, or on the registry, which releases it to
          // close, close's own. An attached server's interrupt is reported once when the departed caller's teardown sent it,
          // and not at all when close's own interrupt, which its waiting caller receives, went first.
          assert.deepEqual(late.filter((operation) => operation === 'session.compact'), caller === 'leaves' ? ['session.compact'] : []);
          const interrupts = late.filter((operation) => operation === 'session.interrupt');
          assert.deepEqual(late.filter((operation) => operation !== 'session.compact' && operation !== 'session.interrupt'), []);
          assert.ok(interrupts.length <= (caller === 'leaves' && mode === 'attached' ? 1 : 0), `interrupt reports: ${interrupts.length}`);
        });
      }
    }
  }

  test(`${raw ? 'raw' : 'registry'} attached: a waiting compaction handed to close is reported once when close's caller leaves before close returns`,
    async () => {
      const late: unknown[] = [];
      const gate = fetchGate((path, method) => method === 'POST' && path === `${SESSION_PATH}/interrupt`, { answerFirst: true });
      const scene = { ...RECORDED, events: [[...start]] };
      const options = { limits: LIMITS, fetch: gate.fetch, onDiagnostic(entry: { reasonCode: string; operation?: string }) {
        if (entry.reasonCode === LATE) late.push(entry.operation);
      } };
      const harness = raw ? await direct('attached', scene, options) : await createOpenCodeAttachHarness(scene, { options });
      const items: string[] = [];
      try {
        const session = await harness.resumeSession();
        const operation = settled(invoke(session, (output) => { items.push(...item(output)); }));
        await until(() => items.length > 0, 'the compaction item to start');
        gate.arm();
        const controller = new AbortController();
        const closing = settled(Promise.resolve(session.close({ reason: 'other', signal: controller.signal })));
        assert.equal(await Promise.race([gate.entered.then(() => 'held'), delay(4500, 'unsent')]), 'held', 'close\'s interrupt answered, held');
        controller.abort();
        assert.equal(await Promise.race([closing, delay(1000, 'pending')]), 'AbortError', 'close\'s caller left at once');
        gate.release();
        assert.notEqual(await Promise.race([operation, delay(5000, 'pending')]), 'pending');
        await delay(300);
      } finally {
        gate.release();
        await harness.dispose();
      }
      assert.deepEqual(items, ['item.started context_compaction in_progress', 'item.completed context_compaction canceled']);
      // On the raw route the compaction's own caller still receives its result; the registry released it to close, whose
      // caller left before close returned. Close's interrupt is the departed close caller's unless the compaction's
      // waiting caller carried it.
      assert.deepEqual(late.filter((operation) => operation === 'session.compact'), raw ? [] : ['session.compact']);
      assert.ok(late.filter((operation) => operation === 'session.interrupt').length <= 1);
      assert.deepEqual(late.filter((operation) => operation !== 'session.compact' && operation !== 'session.interrupt'), []);
    });
}
