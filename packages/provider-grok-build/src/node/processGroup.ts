// ------------------------------------------------------------------------------------------------
//                processGroup.ts - Native process-group quiescence after forced termination
// ------------------------------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const ps = promisify(execFile);

function groupExists(pid: number): boolean {
  try {
    return process.kill(-pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return true;
    throw error;
  }
}

/** An unreaped zombie can retain a process-group ID but can no longer run harness work. */
export async function waitForGrokBuildProcessGroupExit(pid: number, timeoutMs: number): Promise<void> {
  if (pid <= 0 || !groupExists(pid)) return;
  const deadline = performance.now() + timeoutMs;
  do {
    const remaining = deadline - performance.now();
    const { stdout } = await ps('/bin/ps', ['-ax', '-o', 'pgid=', '-o', 'stat='], {
      timeout: Math.max(25, Math.ceil(remaining)),
      maxBuffer: 1_048_576,
    });
    const executing = stdout.split('\n').some((line) => {
      const [group, status] = line.trim().split(/\s+/u);
      return Number(group) === pid && status !== undefined && !status.startsWith('Z');
    });
    if (!executing || !groupExists(pid)) return;
    if (remaining > 20) await delay(20);
  } while (performance.now() < deadline);
  throw new Error('grok_build_process_group_termination_unconfirmed');
}
