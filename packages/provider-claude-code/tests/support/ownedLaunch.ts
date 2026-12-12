// ------------------------------------------------------------------------------------------------
//                ownedLaunch.ts - A test's confined launch, stopped and joined before the trees it writes in are removed
// ------------------------------------------------------------------------------------------------
// A launch starts detached, so from its spawn it leads a process group of its own, a stop during bubblewrap's setup included. A teardown
// signals only through what it still holds: the launch's ChildProcess, and its group while the leader is unreaped (once it is reaped, its
// id and its group's may be another's). It waits, bounded, for the launch's `close`, which comes once the launch itself has exited and
// the piped output Node monitors (its stdout and stderr) has closed, and removes the trees the launch wrote in only after that. At the
// bound it kills the group and waits again; when `close` still does not come, the teardown fails and never removes the trees.
// On Linux the launch is bubblewrap, whose PID namespace the kernel ends once its init exits (confinement.ts). `close` does not show that
// Claude Code or any other process in the namespace has exited: one that closed or redirected that output, or holds only the launch's
// stdin, runs on until the namespace's teardown reaches it. The kernel releases init's descriptors before it kills the rest, and
// bubblewrap's monitor can exit once init reports the command's status, while init still reaps; nothing here bounds that window. On macOS
// the launch execs into its command, so its `close` is that command's exit and the closing of that output.

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { rm } from 'node:fs/promises';
import type { Server, Socket } from 'node:net';
import { setImmediate as afterPoll } from 'node:timers/promises';

/**
 * How long a stopped launch may take to close its output: a killed launch's processes are gone within milliseconds, and the SDK's close
 * kills one whose Claude Code has not ended with its input seven seconds on (after a SIGTERM at two, which a Linux launch ignores).
 */
const LAUNCH_END_MS = 30_000;
/** How long a launch whose group was killed at that bound may take to close its output. */
const KILL_GRACE_MS = 5_000;
/** How long a listener may take to close once its connections are ended. */
const LISTENER_CLOSE_MS = 5_000;

/** A launch this process started, leading a process group of its own. */
export interface OwnedLaunch {
  readonly child: ChildProcess;
  /**
   * Sends `signal` to the launch's group, then to the launch, if it is still unreaped when sent (`afterExitReports`); the send to the
   * launch is made even when the group's failed. Rejects with the error of a send that failed, one Node emits on the launch included,
   * or with both. A group with no member left is no failure, nor, on Darwin, any refused group send: Darwin refuses one to a group whose leader is a zombie, and its EPERM can't be told apart from another refusal.
   */
  readonly kill: (signal: NodeJS.Signals) => Promise<void>;
  /** Sends `signal` to the launch's group alone, as `kill` does; resolves whether it was sent, and rejects as `kill` does. */
  readonly signalGroup: (signal: NodeJS.Signals) => Promise<boolean>;
  /**
   * Settles once the launch's output has closed. After LAUNCH_END_MS it kills the group and waits up to KILL_GRACE_MS for the output to
   * close, then fails; when the output never closed, it lets go of the launch's pipes first, so they cannot keep this process alive. Its
   * timers keep the process alive meanwhile. Each call returns the same wait.
   */
  readonly ended: () => Promise<void>;
  /** Whether `ended` saw the launch's output close within its bounds; once they passed without it, never. */
  readonly removable: () => boolean;
}

/** A bounded wait: true once `event` settles within `ms`, false after. Its timer keeps this process alive meanwhile. */
async function within(event: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([event.then(() => true), new Promise<false>((resolve) => { timer = setTimeout(resolve, ms, false); })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `deliver` in the check phase and settles with its outcome, a throw rejecting. libuv reaps every exited child and only then reports
 * each one's exit, which sets its `exitCode` or `signalCode`, all within its poll phase, and promise jobs run between those reports. So a
 * child whose codes are both null is known to be unreaped, its PID and group still its own, only outside such a batch: after an immediate.
 */
async function afterExitReports<T>(deliver: () => T): Promise<T> {
  await afterPoll();
  return deliver();
}

/** `command` started detached, leading a process group of its own. */
export function spawnOwned(command: string, args: readonly string[], options: SpawnOptions): OwnedLaunch {
  const child = spawn(command, args, { ...options, detached: true });
  const pid = child.pid;
  const closed = pid === undefined ? Promise.resolve() : new Promise<void>((resolve) => { child.once('close', () => resolve()); });
  const unreaped = () => pid !== undefined && child.exitCode === null && child.signalCode === null;
  const toGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid!, signal);
      return true;
    } catch (error) {
      // No member left; or, on Darwin only, any EPERM, since Darwin refuses a group whose leader is a zombie with the same error as any other refusal.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH' || (code === 'EPERM' && process.platform === 'darwin')) return false;
      throw error;
    }
  };
  // Node emits, rather than throws, most errors of a send it could not make.
  const toChild = (signal: NodeJS.Signals) => {
    let failed: unknown;
    const onError = (error: unknown) => { failed = error; };
    child.on('error', onError);
    try {
      child.kill(signal);
    } finally {
      child.off('error', onError);
    }
    if (failed !== undefined) throw failed;
  };
  const kill = (signal: NodeJS.Signals) => afterExitReports(() => {
    if (!unreaped()) return;
    const failures: unknown[] = [];
    for (const send of [toGroup, toChild]) {
      try {
        send(signal);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, `Both sends of ${signal} to the confined launch ${pid} failed`);
  });
  // Set once: destroying the pipes at the last bound can emit `close` while another process still holds their ends.
  let verdict: 'closed' | 'kept' | undefined;
  let ending: Promise<void> | undefined;
  return {
    child,
    kill,
    signalGroup: (signal) => afterExitReports(() => unreaped() && toGroup(signal)),
    ended: () => ending ??= (async () => {
      if (await within(closed, LAUNCH_END_MS)) {
        verdict = 'closed';
        return;
      }
      // A kill that fails still leaves the grace wait and the verdict to run; its error becomes the failure's cause.
      const failedKill = await kill('SIGKILL').then(() => undefined, (error: unknown) => error);
      const failure = (message: string) => new Error(message, failedKill === undefined ? undefined : { cause: failedKill });
      if (await within(closed, KILL_GRACE_MS)) {
        verdict = 'closed';
        throw failure(`The confined launch ${pid} still held its output ${LAUNCH_END_MS} ms after it was stopped, so its process group was `
          + 'killed; its output then closed.');
      }
      verdict = 'kept';
      for (const stream of child.stdio) stream?.destroy();
      throw failure(`The confined launch ${pid} still held its output ${KILL_GRACE_MS} ms after its process group was killed, `
        + `${LAUNCH_END_MS} ms after it was stopped, so this teardown does not remove the trees it wrote in.`);
    })(),
    removable: () => verdict === 'closed',
  };
}

/** Removes `trees` once each of `launches` has ended with its output closed within its bounds; otherwise leaves them (its `ended` fails). */
export async function removeAfterClose(launches: readonly (OwnedLaunch | undefined)[], ...trees: readonly string[]): Promise<void> {
  const owned = launches.filter((launch): launch is OwnedLaunch => launch !== undefined);
  await Promise.all(owned.map((launch) => launch.ended().catch(() => undefined)));
  if (!owned.every((launch) => launch.removable())) return;
  for (const tree of trees) await rm(tree, { recursive: true, force: true });
}

const accepted = new WeakMap<Server, Set<Socket>>();

/** `server`, every connection it accepts from now on owned, so that closeListener destroys it: a client may hold its half open. */
export function ownConnections<T extends Server>(server: T): T {
  const sockets = new Set<Socket>();
  accepted.set(server, sockets);
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return server;
}

/**
 * Closes `server`, an HTTP server or one whose connections `ownConnections` owns, destroying its open connections, and waits up to
 * LISTENER_CLOSE_MS for it to close; past that it unrefs the server and fails naming it.
 */
export async function closeListener(server: Server): Promise<void> {
  const closeAll = (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.bind(server);
  const owned = accepted.get(server);
  if (!closeAll && !owned) throw new TypeError('A listener closeListener closes must be an HTTP server or have its connections owned (ownConnections).');
  if (!server.listening) return;
  const address = JSON.stringify(server.address());
  const closing = new Promise<void>((resolve) => { server.close(() => resolve()); });
  closeAll?.();
  for (const socket of owned ?? []) socket.destroy();
  if (await within(closing, LISTENER_CLOSE_MS)) return;
  server.unref();
  throw new Error(`The listener at ${address} still had a connection ${LISTENER_CLOSE_MS} ms after it was closed.`);
}

/** Runs each cleanup step in turn, every one even when an earlier one fails, then throws what failed: the one error, or all, in order. */
export async function cleanUp(...steps: readonly (() => unknown)[]): Promise<void> {
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, `${failures.length} cleanup steps failed`);
}
