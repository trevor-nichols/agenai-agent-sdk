// ------------------------------------------------------------------------------------------------
//                processes.ts - Whether a process still runs, on macOS and Linux - Node test support
// ------------------------------------------------------------------------------------------------

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';

/** Inspect commands only for our children, or for one previously observed helper after its parent exits. */
export function matchingHelpers(marker: string, knownPid?: number): number[] {
  const candidates = knownPid === undefined
    ? execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n')
      .map((line) => line.trim().split(/\s+/u).map(Number))
      .filter(([, parent]) => parent === process.pid).map(([pid]) => pid)
    : [knownPid];
  // Include this process so ps succeeds even when every candidate has already exited.
  const selected = [process.pid, ...candidates].join(',');
  const rows = execFileSync('ps', ['-ww', '-p', selected, '-o', 'pid=,ppid=,command='], { encoding: 'utf8' });
  return rows.split('\n').filter((line) => line.includes(marker)).flatMap((line) => {
    const [pid, parent] = line.trim().split(/\s+/u, 2).map(Number);
    return pid && pid !== process.pid && (knownPid === undefined ? parent === process.pid : pid === knownPid) ? [pid] : [];
  });
}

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

const pids = () => readdirSync('/proc').filter((name) => /^\d+$/u.test(name)).map(Number);
const namespaceOf = (pid: number) => { try { return readlinkSync(`/proc/${pid}/ns/pid`); } catch { return undefined; } };
const parentOf = (pid: number) => { try { return Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[1]); } catch { return undefined; } };

/** Linux: the PID namespace of `parent`'s child, as bwrap's runs a launch's sandbox. */
export function childNamespace(parent: number): string | undefined {
  const child = pids().find((pid) => parentOf(pid) === parent);
  return child === undefined ? undefined : namespaceOf(child);
}

/** Linux: whether any process still runs in `namespace`. */
export function runsIn(namespace: string): boolean {
  return pids().some((pid) => namespaceOf(pid) === namespace && alive(pid));
}
