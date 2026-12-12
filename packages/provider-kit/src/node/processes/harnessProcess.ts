// ------------------------------------------------------------------------------------------------
//                harnessProcess.ts - Generalizes providerAdapters/{grokBuild,opencode}/nativeProcess.ts
// ------------------------------------------------------------------------------------------------

import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import type { ProviderStderrOption } from '../../diagnostics.js';

const EXIT_STDERR_DRAIN_MS = 250;

export interface HarnessProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface HarnessProcess {
  readonly pid: number;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly exited: Promise<HarnessProcessExit>;
  readonly assertAlive: () => void;
  /** Bytes drained before exit settles. Inherited stderr is sent directly to the parent's descriptor. */
  readonly stderrBytes: () => number;
  readonly terminate: () => Promise<void>;
}

export interface StartHarnessProcessInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stderr?: ProviderStderrOption;
  readonly terminationGraceMs?: number;
  readonly terminationKillWaitMs?: number;
}

export class HarnessProcessError extends Error {
  constructor(readonly reasonCode: string) {
    super('The harness process failed.');
    this.name = 'HarnessProcessError';
  }
}

export function signalHarnessProcessGroup(pid: number | undefined, signal: NodeJS.Signals | 0): boolean {
  if (pid === undefined || pid <= 0) return false;
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function waitForGroupExit(groupExists: () => boolean, graceMs: number): Promise<void> {
  const deadline = performance.now() + graceMs;
  while (groupExists()) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return;
    await delay(Math.min(remaining, 20));
  }
}

async function waitForExit(exited: Promise<unknown>, milliseconds: number): Promise<boolean> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      exited.then(() => true),
      delay(milliseconds, false, { signal: timer.signal }),
    ]);
  } finally {
    timer.abort();
  }
}

export function startHarnessProcess(input: StartHarnessProcessInput): HarnessProcess {
  const stderr = input.stderr ?? 'ignore';
  const graceMs = input.terminationGraceMs ?? 5_000;
  const killWaitMs = input.terminationKillWaitMs ?? 2_000;
  for (const bound of [graceMs, killWaitMs]) {
    if (!Number.isSafeInteger(bound) || bound < 0 || bound > 2_147_483_647) {
      throw new RangeError('Invalid harness termination timeout.');
    }
  }

  const child = spawn(input.command, [...input.args], {
    cwd: input.cwd,
    env: input.env,
    stdio: ['pipe', 'pipe', stderr === 'inherit' ? 'inherit' : 'pipe'],
    detached: true,
    shell: false,
  });
  const { stdin: inputStream, stdout: outputStream, pid } = child;
  if (inputStream === null || outputStream === null) {
    child.once('error', () => undefined);
    child.kill('SIGKILL');
    throw new HarnessProcessError('harness_process_stdio_unavailable');
  }
  const stdin = inputStream;
  const stdout = outputStream;
  const stderrStream = child.stderr;
  const exited = Promise.withResolvers<HarnessProcessExit>();
  void exited.promise.catch(() => undefined);
  const finished = Promise.withResolvers<void>();
  const stderrClosed = new Promise<void>((resolve) => {
    if (stderrStream === null) resolve();
    else stderrStream.once('close', resolve);
  });
  let stopped = false;
  let stderrBytes = 0;
  let termination: Promise<void> | undefined;

  function signalGroup(signal: NodeJS.Signals | 0): boolean {
    try {
      return signalHarnessProcessGroup(pid, signal);
    } catch (error) {
      // Darwin can return EPERM when the only remaining members are zombies.
      if (process.platform !== 'darwin' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      return !stopped && child.kill(signal);
    }
  }

  async function stop(): Promise<void> {
    stdin.end();
    try {
      if (signalGroup('SIGTERM')) {
        await waitForGroupExit(() => signalGroup(0), graceMs);
        signalGroup('SIGKILL');
      }
      if (!await waitForExit(finished.promise, killWaitMs)) {
        throw new HarnessProcessError('harness_process_termination_failed');
      }
      await waitForExit(stderrClosed, EXIT_STDERR_DRAIN_MS);
    } finally {
      stdout.destroy();
      stderrStream?.destroy();
    }
  }

  function terminate(): Promise<void> {
    termination ??= stop();
    return termination;
  }

  child.once('error', () => {
    stopped = true;
    finished.resolve();
    exited.reject(new HarnessProcessError('harness_process_spawn_failed'));
  });
  child.once('exit', (code, signal) => {
    stopped = true;
    finished.resolve();
    void waitForExit(stderrClosed, EXIT_STDERR_DRAIN_MS).then((drained) => {
      if (!drained) stderrStream?.destroy();
      exited.resolve(Object.freeze({ code, signal }));
    });
  });
  stdin.on('error', () => undefined);
  stderrStream?.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.byteLength;
    if (typeof stderr !== 'function') return;
    try {
      stderr(chunk);
    } catch {
      exited.reject(new HarnessProcessError('harness_stderr_callback_failed'));
      void terminate().catch(() => undefined);
    }
  });

  return Object.freeze({
    pid: pid ?? 0,
    stdin,
    stdout,
    exited: exited.promise,
    assertAlive() {
      if (stopped || termination) throw new HarnessProcessError('harness_process_exited');
    },
    stderrBytes: () => stderrBytes,
    terminate,
  });
}
