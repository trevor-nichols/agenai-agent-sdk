// ------------------------------------------------------------------------------------------------
//                closeStop.test.ts - A stop that failed stays owed: closing again stops OpenCode again, never reports it settled (item 7, review 29 A P1-2)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';

import { createOpenCodeHarness, until } from './support/harness.js';
import { settle } from './support/interruptibleTurn.js';
import { RECORDED } from './support/lifecycleScene.js';
import { alive } from './support/processes.js';

test('a close OpenCode could not be stopped in fails; closing again stops it again, failing while it runs and settling once it exited', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'] }, { options: {
    limits: { serverStartTimeoutMs: 10_000, terminationGraceMs: 100 },
    // OpenCode left in the application's own process group: the provider's group signals cannot reach it.
    spawn: (command, args, options) => spawn(command, args, { ...options, detached: false }),
  } });
  let pid = 0;
  try {
    const session = await harness.createSession();
    pid = harness.requests().find((entry) => entry.kind === 'launch')?.pid ?? 0;
    for (const attempt of ['first', 'again']) {
      await assert.rejects(async () => session.close({ reason: 'other' }), { reasonCode: 'opencode_process_termination_failed' }, attempt);
      assert.equal(alive(pid), true, `${attempt}: OpenCode still runs`);
    }
    process.kill(pid, 'SIGKILL');
    await until(() => !alive(pid), 'OpenCode to stop');
    await session.close({ reason: 'other' });
  } finally {
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    await harness.dispose();
  }
});

// Review 29 A P1-2: a close that returned at its deadline while its spawned server's stop went on, that stop then failing.
test('a stop that fails after close returned stays owed: the next close stops OpenCode again and waits for its exit', { timeout: 12_000 }, async () => {
  const originalKill = process.kill;
  const failed = Promise.withResolvers<void>();
  let pid = 0;
  let stopAttempts = 0;
  const harness = await createOpenCodeHarness(RECORDED as never, { native: true, options: {
    limits: { serverStartTimeoutMs: 500, terminationGraceMs: 100 },
    onDiagnostic(entry) { if (entry.reasonCode === 'opencode_process_termination_failed') failed.resolve(); },
    spawn,
  } });
  try {
    const session = await harness.resumeSession();
    pid = harness.requests().find((entry) => entry.kind === 'launch')?.pid ?? 0;
    assert.ok(pid > 0);
    // OpenCode's group takes no signal of the first stop, and every signal after it.
    process.kill = ((target: number, signal?: NodeJS.Signals) => {
      if (target !== -pid) return originalKill(target, signal);
      if (signal === 'SIGTERM') stopAttempts += 1;
      if (stopAttempts <= 1) return true;
      return alive(pid) ? originalKill(pid, signal) : true;
    }) as typeof process.kill;
    // Close returns at its deadline with the stop still going: owed, so it fails, retryably (Codex's review 39 A).
    assert.equal(await settle(session.close({ reason: 'idle' })), 'opencode_close_deadline_exceeded');
    assert.equal(alive(pid), true, 'close returned at its deadline, the stop going on');
    await Promise.race([failed.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('the stop never failed')), 6_000))]);
    await session.close({ reason: 'idle' });
    assert.deepEqual({ stopAttempts, running: alive(pid) }, { stopAttempts: 2, running: false });
  } finally {
    process.kill = originalKill;
    if (pid && alive(pid)) originalKill(pid, 'SIGKILL');
    await harness.dispose().catch(() => undefined);
  }
});
