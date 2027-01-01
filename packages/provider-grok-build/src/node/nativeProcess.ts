// ------------------------------------------------------------------------------------------------
//                nativeProcess.ts - One `grok agent stdio` child process and its process group
// ------------------------------------------------------------------------------------------------

import { spawn } from 'node:child_process';
import { finished } from 'node:stream/promises';
import { waitForGrokBuildProcessGroupExit } from './processGroup.js';
import type { GrokBuildProcess, GrokBuildProcessExit, StartGrokBuildProcessInput } from '../processContracts.js';

export type { GrokBuildProcess, GrokBuildProcessExit, GrokBuildProcessFactory, StartGrokBuildProcessInput } from '../processContracts.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export class GrokBuildProcessError extends Error {
  constructor(readonly reasonCode: string) {
    super('Grok Build process failed.');
    this.name = 'GrokBuildProcessError';
  }
}

// ------------------------------------------------------------------------------------------------
//                Helpers
// ------------------------------------------------------------------------------------------------

const STDERR_DRAIN_MS = 250;

/** Grok's tools run in its process group; stopping the session stops them with it. */
function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

function waitFor(promise: Promise<unknown>, milliseconds: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), milliseconds);
    void promise.then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(true); });
  });
}

// ------------------------------------------------------------------------------------------------
//                Process Lifecycle
// ------------------------------------------------------------------------------------------------

export function startGrokBuildProcess(input: StartGrokBuildProcessInput): GrokBuildProcess {
  const child = spawn(input.command, [...input.args], {
    cwd: input.cwd,
    env: { ...input.env },
    stdio: ['pipe', 'pipe', input.stderr === 'inherit' ? 'inherit' : 'pipe'],
    detached: true,
    windowsHide: true,
    shell: false,
  });
  const exit = Promise.withResolvers<GrokBuildProcessExit>();
  let exited = false;
  child.once('error', () => {
    exited = true;
    exit.reject(new GrokBuildProcessError('grok_build_process_spawn_failed'));
  });
  child.once('exit', (code, signal) => {
    exited = true;
    exit.resolve(Object.freeze({ code, signal }));
  });
  void exit.promise.catch(() => undefined);
  // Failed spawns can expose pipes before Node emits the error. Never return a launch
  // handle or record sent arguments for a child that did not start.
  const pid = child.pid;
  if (pid === undefined || pid <= 0) {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    throw new GrokBuildProcessError('grok_build_process_spawn_failed');
  }
  if (!child.stdin || !child.stdout || (!child.stderr && input.stderr !== 'inherit')) {
    child.kill('SIGKILL');
    throw new GrokBuildProcessError('grok_build_process_stdio_unavailable');
  }
  const stdin = child.stdin;
  let stderrBytes = 0;
  stdin.on('error', () => undefined);
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.byteLength;
    if (typeof input.stderr === 'function') {
      try { input.stderr(chunk); } catch { /* A diagnostic observer does not own the process. */ }
    }
  });
  const stderrDrained = child.stderr && finished(child.stderr, { cleanup: true }).catch(() => undefined);
  // The process can exit before the pipe delivers its final bytes. Bound the read if a tool inherited the pipe.
  const drainStderr = () => stderrDrained && waitFor(stderrDrained, STDERR_DRAIN_MS);
  const settledExit = exit.promise.then(async (result) => {
    await drainStderr();
    return result;
  });
  void settledExit.catch(() => undefined);
  /** macOS answers EPERM for a group whose remaining members are all zombies; a running Grok is signalled itself. */
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      signalProcessGroup(pid, signal);
    } catch (error) {
      if (process.platform !== 'darwin' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      if (!exited) child.kill(signal);
    }
  };
  let termination: Promise<void> | null = null;

  return Object.freeze({
    pid,
    stdin,
    stdout: child.stdout,
    exited: settledExit,
    assertAlive() {
      if (exited) throw new GrokBuildProcessError('grok_build_process_exited');
    },
    stderrBytes: () => stderrBytes,
    terminate() {
      if (termination) return termination;
      const attempt = (async () => {
        stdin.end();
        const killWait = input.terminationKillWaitMs ?? 2_000;
        if (!exited && !await waitFor(exit.promise, input.gracefulStdinMs ?? 500)) {
          signalGroup('SIGTERM');
          await waitFor(exit.promise, input.terminationGraceMs ?? 5_000);
        }
        signalGroup('SIGKILL');
        if (!exited && !await waitFor(exit.promise, killWait)) {
          throw new GrokBuildProcessError('grok_build_process_termination_failed');
        }
        await waitForGrokBuildProcessGroupExit(pid, killWait);
        await drainStderr();
      })().finally(() => {
        // A process that left Grok's group may still hold the pipes; The provider stops reading them.
        child.stdout?.destroy();
        child.stderr?.destroy();
      });
      termination = attempt;
      void attempt.catch(() => { if (termination === attempt) termination = null; });
      return attempt;
    },
  });
}
