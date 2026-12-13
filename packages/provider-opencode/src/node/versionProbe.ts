// ------------------------------------------------------------------------------------------------
//                versionProbe.ts - Bounded `opencode --version`
// ------------------------------------------------------------------------------------------------

import { spawn, type ChildProcess } from 'node:child_process';

import type { OpenCodeFailure } from './diagnostics.js';
import { openCodeLogDirectory } from './environmentVariables.js';
import { openCodeVersionFromOutput } from './version.js';

/** After OpenCode exits, output still in the pipe arrives within this window; a descendant cannot extend it. */
const EXIT_OUTPUT_DRAIN_MS = 250;
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const VERSION_OUTPUT_MAX_BYTES = 1_024;

function killProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group is gone once its last member exited.
  }
}

interface BoundedRun {
  /** Why the run left no usable output; absent when OpenCode exited 0 within the bounds. */
  readonly failure?: 'spawn_failed' | 'timeout' | 'output_exceeded' | 'exited' | 'canceled';
  readonly output: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
}

/**
 * Runs the installed OpenCode briefly in its own process group. Every settlement stops the whole group and releases
 * its streams; stderr is counted, never read.
 */
function runBounded(input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  /** Ends the run: nothing is spawned once it has aborted, and a running process group is ended. */
  readonly signal?: AbortSignal;
}): Promise<BoundedRun> {
  return new Promise((resolve) => {
    const bytes = { stdout: 0, stderr: 0 };
    if (input.signal?.aborted) {
      resolve(Object.freeze({ failure: 'canceled', output: '', exitCode: null, signal: null, stdoutBytes: 0, stderrBytes: 0 }));
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(input.command, [...input.args], { env: input.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true, windowsHide: true, shell: false });
    } catch {
      resolve(Object.freeze({ failure: 'spawn_failed', output: '', exitCode: null, signal: null, stdoutBytes: 0, stderrBytes: 0 }));
      return;
    }
    const chunks: Buffer[] = [];
    let exit: Readonly<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
    let settled = false;
    let drain: ReturnType<typeof setTimeout> | undefined;
    const settle = (reason?: BoundedRun['failure']) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(drain);
      input.signal?.removeEventListener('abort', cancel);
      killProcessGroup(child.pid);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const failure = reason ?? (exit?.code === 0 ? undefined : 'exited');
      resolve(Object.freeze({ ...(failure ? { failure } : {}), output: failure ? '' : Buffer.concat(chunks).toString('utf8').trim(),
        exitCode: exit?.code ?? null, signal: exit?.signal ?? null, stdoutBytes: bytes.stdout, stderrBytes: bytes.stderr }));
    };
    const deadline = setTimeout(() => settle('timeout'), input.timeoutMs);
    const cancel = () => settle('canceled');
    input.signal?.addEventListener('abort', cancel, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes.stdout += chunk.length;
      if (bytes.stdout > input.maxBytes) settle('output_exceeded');
      else chunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => { bytes.stderr += chunk.length; });
    child.once('error', () => settle('spawn_failed'));
    child.once('exit', (code, signal) => {
      exit = { code, signal };
      // A run already settled (canceled, timed out) arms nothing more.
      if (!settled) drain = setTimeout(() => settle(), EXIT_OUTPUT_DRAIN_MS);
    });
    child.once('close', (code, signal) => {
      exit ??= { code, signal };
      settle();
    });
  });
}

/** A version, or why OpenCode did not report one: an inconclusive probe, never a reason to refuse the executable. */
export type OpenCodeVersionProbe = Readonly<{ version: string }> | Readonly<{ failure: OpenCodeFailure }>;

/** `opencode --version` with the instance's environment, without credentials or a password. */
export async function probeOpenCodeVersion(input: {
  readonly binaryPath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}): Promise<OpenCodeVersionProbe> {
  const run = await runBounded({ command: input.binaryPath, args: ['--version'], env: input.env,
    maxBytes: VERSION_OUTPUT_MAX_BYTES, timeoutMs: VERSION_PROBE_TIMEOUT_MS, ...(input.signal ? { signal: input.signal } : {}) });
  const version = run.failure ? undefined : openCodeVersionFromOutput(run.output);
  if (version !== undefined) return { version };
  const reasonCode = `opencode_version_probe_${run.failure ?? 'unparsed'}`;
  const diagnostic = Object.freeze({ reasonCode, exitCode: run.exitCode, signal: run.signal, stderrBytes: run.stderrBytes,
    stdoutBytes: run.stdoutBytes, harnessLogs: Object.freeze([openCodeLogDirectory(input.env)]) });
  return { failure: Object.freeze({ reasonCode, diagnostics: async () => diagnostic }) };
}
