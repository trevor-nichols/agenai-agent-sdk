// ------------------------------------------------------------------------------------------------
//                failedSpawn.test.ts - A spawn that fails signals no process group (checklist 11)
// ------------------------------------------------------------------------------------------------
// When Claude Code cannot be started (its working directory does not exist), the harness has no pid,
// and a group signal to it would be `kill(-0)`: the caller's own group. The opening runs in a child
// started detached (tests/support/failedSpawnChild.ts), whose group holds a canary, so if the defect
// returns it ends that child's group and never this test runner. Asserted from here: the child exits
// on its own, the canary still runs, and the opening rejected with the start failure.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

test('a session whose spawn fails signals no group: the launcher and a canary in its group survive, and the opening fails', { timeout: 60_000 }, async (t) => {
  const child = spawn(process.execPath, ['--import', './tests/support/homeGuard.ts', '--import', 'tsx', 'tests/support/failedSpawnChild.ts'],
    { cwd: PACKAGE, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const records: Record<string, unknown>[] = [];
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    for (const line of chunk.split('\n').filter(Boolean)) records.push(JSON.parse(line) as Record<string, unknown>);
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  t.after(() => {
    // The child's own group, never this one: its pid leads it.
    if (child.pid !== undefined && child.pid > 0) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already ended. */ } }
  });
  const [code, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
  const canary = records.find((record) => typeof record.canary === 'number')?.canary as number | undefined;
  assert.ok(canary, `the child started its canary (${stderr.slice(-400)})`);
  const canaryAlive = alive(canary);
  assert.deepEqual({ code, signal }, { code: 0, signal: null }, `the launcher ended on its own, not by a signal (${stderr.slice(-400)})`);
  assert.ok(canaryAlive, 'the canary in the launcher\'s group still runs');
  assert.deepEqual(records.find((record) => 'rejected' in record || 'opened' in record), { rejected: 'claude_code_session_start_failed' });
});
