// ------------------------------------------------------------------------------------------------
//                processes.ts - Whether a process still runs, on macOS and Linux - Node test support
// ------------------------------------------------------------------------------------------------

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';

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
