// ------------------------------------------------------------------------------------------------
//                processes.ts - Whether a process still runs, on macOS and Linux - Node test support
// ------------------------------------------------------------------------------------------------

import { execFileSync } from 'node:child_process';

/** A stopped process its parent has not reaped yet is a zombie: it no longer runs. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  try {
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
