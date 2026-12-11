// ------------------------------------------------------------------------------------------------
//                silentWrites.test.ts - Review 32 A P1s 1 and 2: a write OpenCode has not answered ends its caller's wait at its abort, and a reset is no answer (item 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration } from './support/harness.js';
import { RECORDED, SESSION_PATH, selection } from './support/lifecycleScene.js';
import { alive } from './support/processes.js';

const nativeFetch = globalThis.fetch;
const outcome = (work: unknown) => Promise.resolve(work).then(() => 'resolved', (error: { reasonCode?: string; message?: string }) => error.reasonCode ?? error.message ?? 'failed');

for (const [mode, harnessFor] of [['attached', createOpenCodeAttachHarness], ['spawned', createOpenCodeHarness]] as const) {
  // Review 33 A and 43 A: an attached connection's release is no exit, so disposal owes the creation until OpenCode answers it.
  test(`review 32 A P1-1, ${mode}: a creation OpenCode accepted and never answers ends at its caller's abort; ${mode === 'spawned'
    ? 'its server stops, disposal returns' : 'disposal owes it until OpenCode answers'}`, { timeout: 15_000 }, async () => {
    const entered = Promise.withResolvers<number>();
    const answer = Promise.withResolvers<void>();
    const controller = new AbortController();
    let bindings = 0;
    const settled: unknown[] = [];
    const harness = await harnessFor(RECORDED as never, { options: {
      limits: { serverStartTimeoutMs: 450, requestTimeoutMs: 500, terminationGraceMs: 60 },
      onDiagnostic(entry: { reasonCode: string; operation?: string; outcome?: string }) {
        if (entry.reasonCode === 'opencode_write_settled_unawaited') settled.push({ operation: entry.operation, outcome: entry.outcome });
      },
      async fetch(url, init) {
        const response = await nativeFetch(url, init);
        if (init?.method === 'POST' && new URL(String(url)).pathname === '/api/session') {
          entered.resolve(response.status);
          await answer.promise;
        }
        return response;
      },
    } });
    let opened: Promise<string> | undefined;
    try {
      opened = outcome(harness.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
        configuration: openCodeSelectedConfiguration(), signal: controller.signal, onBindingCreated: () => { bindings += 1; } }));
      assert.ok([200, 201].includes(await entered.promise));
      controller.abort();
      const afterAbort = await Promise.race([opened, delay(1_000, 'still pending')]);
      const disposal = await Promise.race([outcome(harness.instance.dispose()), delay(8_000, 'missed deadline')]);
      const running = mode === 'spawned' ? harness.requests().filter(({ kind }) => kind === 'launch').map(({ pid }) => pid as number).filter(alive) : [];
      answer.resolve();
      await delay(50);
      const again = mode === 'spawned' ? 'resolved' : await outcome(harness.instance.dispose());
      assert.deepEqual({ ended: afterAbort !== 'still pending', disposal, again, running, bindings }, { ended: true,
        disposal: mode === 'spawned' ? 'resolved' : 'opencode_instance_dispose_deadline_exceeded', again: 'resolved', running: [], bindings: 0 }, String(afterAbort));
      // The caller left before disposal began, which only waits for the creation, so it keeps its one report (the 10:25
      // ruling): the spawned server's verified exit leaves it unanswered; the attached response arrives after the deadline.
      assert.deepEqual(settled, [{ operation: 'session.create', outcome: mode === 'spawned' ? 'unanswered' : 'answered' }]);
    } finally {
      answer.resolve();
      await opened;
      await harness.dispose().catch(() => undefined);
    }
  });
}

test('review 32 A P1-2: a restore whose exchange resets while its attached server runs stays owed: unconfirmed at the deadline, never not restored', { timeout: 15_000 }, async () => {
  const sent = Promise.withResolvers<void>();
  const putBack = Promise.withResolvers<void>();
  const applied = Promise.withResolvers<Response>();
  const reports: string[] = [];
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: {
    limits: { serverStartTimeoutMs: 450, requestTimeoutMs: 650 },
    onDiagnostic({ reasonCode }: { reasonCode: string }) { if (/restored|unconfirmed/u.test(reasonCode)) reports.push(reasonCode); },
    async fetch(url: string | URL | Request, init?: RequestInit) {
      if (new URL(String(url)).pathname === `${SESSION_PATH}/agent` && init?.method === 'POST' && JSON.parse(String(init.body)).agent === 'build') {
        // The connection resets after the restore is sent; OpenCode, still up, applies it only later.
        void putBack.promise.then(() => nativeFetch(url, init)).then(applied.resolve, applied.reject);
        sent.resolve();
        throw new TypeError('HTTP socket reset before response');
      }
      return nativeFetch(url, init);
    },
  } as never });
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    const closing = outcome(session.close({ reason: 'idle' }));
    await sent.promise;
    const early = await Promise.race([closing, delay(325, 'pending')]);
    const before = [...reports];
    const closed = await closing;
    await delay(2_400);
    const late = [...reports];
    const again = await outcome(session.close({ reason: 'shutdown' }));
    putBack.resolve();
    assert.deepEqual({ early, before, closed, late, again }, { early: 'pending', before: [], closed: 'opencode_close_deadline_exceeded',
      late: ['opencode_setting_unconfirmed'], again: 'opencode_close_deadline_exceeded' });
    // A shared session's current value can agree even while the original write remains unconfirmed.
    const answer = await applied.promise;
    assert.equal(answer.ok, true);
    await answer.arrayBuffer();
    const response = await nativeFetch(harness.server().url + SESSION_PATH);
    assert.equal((await response.json()).data.agent, 'build');
    assert.equal(await outcome(session.close({ reason: 'shutdown' })), 'opencode_close_deadline_exceeded');
    assert.ok(!reports.includes('opencode_settings_not_restored'), JSON.stringify(reports));
  } finally {
    putBack.resolve();
    await harness.dispose().catch(() => undefined);
  }
});
