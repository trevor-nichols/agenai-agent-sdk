// ------------------------------------------------------------------------------------------------
//                process.ts - Claude Code in its own process group, launched as the SDK asks (checklist 11)
// ------------------------------------------------------------------------------------------------
// The SDK's `spawnClaudeCodeProcess` hands over Anthropic's own command, arguments, working directory
// and environment; they reach provider-kit's harness process unchanged. Only ownership differs: the
// process leads its own group, so closing ends Claude Code and everything it started. Close first lets
// Claude Code exit on its own (the SDK closes stdin and gives it a grace window), then ends the group.

import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { startHarnessProcess, type HarnessProcess } from '@agen-ai/provider-kit/node';

import type { ClaudeCodeProcessHost } from '../publicTypes.js';
import type { ClaudeCodeSpawnedProcess, ClaudeCodeSpawnOptions } from '../sdk/contracts.js';
import type { ClaudeCodeProcessRegistry } from './processRegistry.js';

/** The SDK's own graceful window after stdin closes is about two seconds. */
export const CLAUDE_CODE_EXIT_GRACE_MS = 3_000;
const GROUP_TERM_GRACE_MS = 2_000;
/** One child's whole end: Claude Code's normal grace, then SIGTERM and SIGKILL, each with its own grace. */
export const CLAUDE_CODE_SHUTDOWN_MS = CLAUDE_CODE_EXIT_GRACE_MS + 2 * GROUP_TERM_GRACE_MS;
const ps = promisify(execFile);

type ProcessRow = readonly [pid: number, pgid: number, zombie: boolean];

/** A group the provider may signal: a started child's pid. A failed spawn reports 0, and `kill(-0)` is the caller's own group. */
const isOwnedGroup = (pid: number | undefined): pid is number => pid !== undefined && Number.isInteger(pid) && pid > 0;

/** The process table: /proc on Linux (slim images ship no ps), ps elsewhere. */
async function processTable(): Promise<readonly ProcessRow[]> {
  if (process.platform === 'linux') {
    const names = (await readdir('/proc')).filter((name) => /^\d+$/u.test(name));
    const rows = await Promise.all(names.map(async (name): Promise<ProcessRow[]> => {
      const stat = await readFile(`/proc/${name}/stat`, 'utf8').catch(() => undefined);
      // `pid (comm) state ppid pgrp …`; comm may itself contain spaces and parentheses.
      const fields = stat?.slice(stat.lastIndexOf(')') + 2).split(' ');
      return fields ? [[Number(name), Number(fields[2]), fields[0] === 'Z']] : [];
    }));
    return rows.flat();
  }
  const { stdout } = await ps('/bin/ps', ['-ax', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat='], { maxBuffer: 8 * 1_048_576, timeout: 5_000 });
  return stdout.split('\n').flatMap((line): ProcessRow[] => {
    const [pid, pgid, stat] = line.trim().split(/\s+/u);
    return stat === undefined ? [] : [[Number(pid), Number(pgid), stat.startsWith('Z')]];
  });
}

/**
 * Live members of a process group. Signalled one by one: once the leader is a zombie, Darwin refuses a group signal. While the table
 * cannot be read (`ps` timing out or failing to start on a crowded machine), the group itself stands for its members, so a caller keeps
 * signalling and waiting until it is gone or its deadline passes, never stopping on an error.
 */
async function liveMembers(group: number): Promise<number[]> {
  if (!isOwnedGroup(group)) return [];
  try { process.kill(-group, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return []; }
  try {
    return (await processTable()).flatMap(([pid, pgid, zombie]) => (pgid === group && !zombie ? [pid] : []));
  } catch {
    return [-group];
  }
}

/** SIGKILL for every process in `group`, until none is left: false when one is still there at the grace period's end. */
export async function killClaudeCodeProcessGroup(group: number): Promise<boolean> {
  if (!isOwnedGroup(group)) return true;
  const deadline = performance.now() + GROUP_TERM_GRACE_MS;
  do {
    try { process.kill(-group, 'SIGKILL'); } catch { /* A zombie leader makes Darwin refuse the group signal. */ }
    const live = await liveMembers(group);
    if (live.length === 0) return true;
    for (const pid of live) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* Already gone. */ }
    }
    await delay(20);
  } while (performance.now() < deadline);
  return false;
}

/** Ends every process in Claude Code's group: SIGTERM, then SIGKILL after a grace period. */
export async function endClaudeCodeProcessGroup(group: number): Promise<void> {
  if (!isOwnedGroup(group)) return;
  for (const [signal, graceMs] of [['SIGTERM', GROUP_TERM_GRACE_MS], ['SIGKILL', GROUP_TERM_GRACE_MS]] as const) {
    try { process.kill(-group, signal); } catch { /* A zombie leader makes Darwin refuse the group signal. */ }
    for (const pid of await liveMembers(group)) {
      try { process.kill(pid, signal); } catch { /* Already gone. */ }
    }
    const deadline = performance.now() + graceMs;
    while (performance.now() < deadline) {
      if ((await liveMembers(group)).length === 0) return;
      await delay(20);
    }
  }
  throw new Error('claude_code_process_group_termination_unconfirmed');
}

export interface ClaudeCodeProcessOwner {
  readonly spawn: (options: ClaudeCodeSpawnOptions) => ClaudeCodeSpawnedProcess;
  readonly pid: () => number | undefined;
  /** Settles once every Claude Code it started has exited, as the operating system reports it (at once if it started none). */
  readonly exited: () => Promise<void>;
  /** Whether a process it started is not yet confirmed ended. */
  readonly owed: () => boolean;
  /**
   * Waits for Claude Code to exit within its normal shutdown grace, then ends its whole group (SIGTERM, then SIGKILL), never cutting that
   * grace short, so Claude Code can stop the tool processes it started. Resolves whether every group it started was confirmed ended. A
   * call while one runs joins it; one after a close that could not confirm a group stops that group again.
   */
  readonly close: () => Promise<boolean>;
}

/** The process as the SDK sees it: its own pipes, and `kill` with Node's ChildProcess semantics. */
function spawned(harness: HarnessProcess): ClaudeCodeSpawnedProcess {
  const events = new EventEmitter();
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let killed = false;
  harness.exited.then(
    (exit) => { exitCode = exit.code; signalCode = exit.signal; events.emit('exit', exit.code, exit.signal); },
    (error: unknown) => { events.emit('error', error instanceof Error ? error : new Error('Claude Code did not start.')); },
  );
  return {
    stdin: harness.stdin,
    stdout: harness.stdout,
    get killed() { return killed; },
    get exitCode() { return exitCode; },
    get signalCode() { return signalCode; },
    /**
     * Like ChildProcess.kill: true once the signal was delivered, false after exit (the SDK reads exitCode, never
     * this result). The whole group receives it; if Darwin refuses the group signal, the process itself still does.
     */
    kill(signal: NodeJS.Signals): boolean {
      if (exitCode !== null || signalCode !== null || !isOwnedGroup(harness.pid)) return false;
      for (const target of [-harness.pid, harness.pid]) {
        try { process.kill(target, signal); killed = true; return true; } catch { /* Try the process itself. */ }
      }
      return false;
    },
    on(event: 'exit' | 'error', listener: (...args: unknown[]) => void) { events.on(event, listener); },
    once(event: 'exit' | 'error', listener: (...args: unknown[]) => void) { events.once(event, listener); },
    off(event: 'exit' | 'error', listener: (...args: unknown[]) => void) { events.off(event, listener); },
  } as ClaudeCodeSpawnedProcess;
}

/** Ends `harness`'s whole group and the harness itself: true once the group is confirmed gone. */
async function stopGroup(harness: HarnessProcess): Promise<boolean> {
  const ended = await endClaudeCodeProcessGroup(harness.pid).then(() => true, () => false);
  await harness.terminate();
  return ended;
}

export function createClaudeCodeProcessOwner(input: {
  readonly stderr: (chunk: Uint8Array) => void;
  /** A group started after close finished could not be confirmed ended: there is no close left to report it, so this does. */
  readonly unconfirmed?: () => void;
  /** The instance's registry: each process is in it from spawn until its group is confirmed ended, and dispose waits for it. */
  readonly registry?: ClaudeCodeProcessRegistry;
  /** The operating system: starting Claude Code, and ending a started process's whole group (true once confirmed gone). */
  readonly host?: ClaudeCodeProcessHost;
  /** A child process exists: the operating system started it (it has a process id). */
  readonly onSpawned?: () => void;
}): ClaudeCodeProcessOwner {
  const host = input.host ?? { start: startHarnessProcess, stop: stopGroup };
  const children: HarnessProcess[] = [];
  /** Each child's end while it runs or once confirmed: close's loop and a launch after close began share it; a failed one is owed again. */
  const ending = new Map<HarnessProcess, Promise<boolean>>();
  /** Each child whose group was confirmed ended. */
  const confirmedEnded = new Set<HarnessProcess>();
  const registered = new Map<HarnessProcess, ReturnType<ClaudeCodeProcessRegistry['add']>>();
  let closing: Promise<boolean> | undefined;
  let began = false;
  let closed = false;

  /** Ends one child's group with Claude Code's normal shutdown grace: true once it is confirmed gone. */
  async function end(harness: HarnessProcess): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([harness.exited.catch(() => undefined), new Promise((resolve) => { timer = setTimeout(resolve, CLAUDE_CODE_EXIT_GRACE_MS); })]);
    clearTimeout(timer);
    return host.stop(harness);
  }
  const retire = (harness: HarnessProcess): Promise<boolean> => {
    if (confirmedEnded.has(harness)) return Promise.resolve(true);
    let done = ending.get(harness);
    if (!done) {
      // A stop that cannot be confirmed leaves the process registered, never dropped: the next close, or the instance's dispose, stops it
      // again.
      done = end(harness).catch(() => false).then((ended) => {
        registered.get(harness)?.ended(ended);
        if (ended) confirmedEnded.add(harness);
        else ending.delete(harness);
        return ended;
      });
      ending.set(harness, done);
    }
    return done;
  };

  return Object.freeze({
    spawn(options: ClaudeCodeSpawnOptions): ClaudeCodeSpawnedProcess {
      // Node's own spawn drops `undefined` environment values the same way; nothing else is added, removed or reordered.
      const env = Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
      const harness = host.start({
        command: options.command, args: options.args, env, ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        stderr: (chunk) => input.stderr(chunk),
      });
      children.push(harness);
      if (harness.pid !== undefined && harness.pid > 0) input.onSpawned?.();
      // The registry's own stop of it, once confirmed, ends it here too: the session no longer owes it.
      if (input.registry) registered.set(harness, input.registry.add(() => host.stop(harness).catch(() => false).then((ended) => {
        if (ended) confirmedEnded.add(harness);
        return ended;
      })));
      const child = spawned(harness);
      // A launch that arrives after close began is owned all the same and its end starts at once, with the same grace: close's loop joins
      // it while that runs, and after it the owner reports a group it cannot confirm ended.
      // A late one whose stop fails leaves close owed: the next close stops it again rather than reusing a completed one.
      if (began) void retire(harness).then((ended) => {
        if (ended) return;
        closing = undefined;
        if (closed) input.unconfirmed?.();
      });
      // As Node's spawn does with the SDK's forwarded signal: SIGTERM on abort.
      if (options.signal?.aborted) child.kill('SIGTERM');
      else options.signal?.addEventListener('abort', () => { child.kill('SIGTERM'); }, { once: true });
      return child;
    },
    pid: () => {
      const pid = children.at(-1)?.pid;
      return isOwnedGroup(pid) ? pid : undefined;
    },
    exited: () => Promise.all(children.map((child) => child.exited.then(() => undefined, () => undefined))).then(() => undefined),
    owed: () => children.some((child) => !confirmedEnded.has(child)),
    close(): Promise<boolean> {
      began = true;
      closing ??= (async () => {
        let confirmed = true;
        for (let ended = 0; ended < children.length;) {
          const batch = children.slice(ended);
          ended = children.length;
          // A group whose end cannot be confirmed (the table unreadable, a member that will not die) is reported, never dropped.
          for (const outcome of await Promise.all(batch.map(retire))) if (!outcome) confirmed = false;
        }
        closed = true;
        if (!confirmed) closing = undefined;
        return confirmed;
      })();
      return closing;
    },
  });
}
