// ------------------------------------------------------------------------------------------------
//                disposalDeadline.test.ts - Disposal returns by its own deadline, long enough for every stop OpenCode needs (item 7, review 29 A P1-1)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness } from './support/harness.js';
import { settle } from './support/interruptibleTurn.js';
import { RECORDED } from './support/lifecycleScene.js';
import { alive } from './support/processes.js';

const nativeFetch = globalThis.fetch;

test('disposal returns by its deadline while an attached close read it waits on is held, the read going on past it', { timeout: 12_000 }, async () => {
  const deadlineMs = 800;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = false;
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: {
    limits: { serverStartTimeoutMs: deadlineMs / 2, requestTimeoutMs: 3_500 },
    async fetch(url, init) {
      const response = await nativeFetch(url, init);
      if (hold && new URL(String(url)).pathname === '/api/session/active') {
        hold = false;
        entered.resolve();
        await release.promise;
      }
      return response;
    },
  } });
  try {
    await harness.resumeSession();
    hold = true;
    const started = performance.now();
    const disposal = settle(harness.instance.dispose()).then((result) => ({ result, ms: Math.round(performance.now() - started) }));
    await entered.promise;
    const timer = setTimeout(release.resolve, 1_900);
    try {
      const outcome = await disposal;
      assert.ok(outcome.ms < deadlineMs + 350, JSON.stringify({ deadlineMs, ...outcome }));
    } finally {
      clearTimeout(timer);
    }
  } finally {
    release.resolve();
    await harness.dispose().catch(() => undefined);
  }
});

// The deadline is long enough for each stop the registry tries: one whose signals OpenCode does not take is tried again.
for (const failures of [1, 2]) {
  test(`disposal tries a stop OpenCode did not take ${failures === 1 ? 'once' : 'twice'} again, and returns once the spawned server exited`, { timeout: 12_000 }, async () => {
    const originalKill = process.kill;
    let pid = 0;
    let stopAttempts = 0;
    const harness = await createOpenCodeHarness(RECORDED as never, { native: true, options: {
      limits: { serverStartTimeoutMs: 500, terminationGraceMs: 100 }, spawn,
    } });
    try {
      await harness.resumeSession();
      pid = harness.requests().find((entry) => entry.kind === 'launch')?.pid ?? 0;
      assert.ok(pid > 0);
      process.kill = ((target: number, signal?: NodeJS.Signals) => {
        if (target !== -pid) return originalKill(target, signal);
        if (signal === 'SIGTERM') stopAttempts += 1;
        if (stopAttempts <= failures) return true;
        return alive(pid) ? originalKill(pid, signal) : true;
      }) as typeof process.kill;
      const disposal = await settle(harness.instance.dispose());
      assert.deepEqual({ stopAttempts, running: alive(pid) }, { stopAttempts: failures + 1, running: false }, disposal);
    } finally {
      process.kill = originalKill;
      if (pid && alive(pid)) originalKill(pid, 'SIGKILL');
      await harness.dispose().catch(() => undefined);
    }
  });
}
