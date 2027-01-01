// ------------------------------------------------------------------------------------------------
//                command.ts - Bounded `claude auth ...` runner that owns its POSIX process group
// ------------------------------------------------------------------------------------------------
// Unlike provider-kit's bounded runner this keeps stdout on any exit code (`auth status` exits 1 when
// signed out) and settles only once the command has exited and no process of its group is left. Stderr
// is counted, never kept (D34).

import { spawn, type ChildProcess } from 'node:child_process';

import { killClaudeCodeProcessGroup } from '../session/process.js';
import type { ClaudeCodeProcessRegistry } from '../session/processRegistry.js';

const EXIT_OUTPUT_DRAIN_MS = 250;

export type ClaudeCodeAuthCommandStop = 'timeout' | 'oversized' | 'spawn_failed' | 'aborted';

interface ExitFacts {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderrBytes: number;
  /** A process of the command's group was still there at the end of the grace period (reported by the caller). */
  readonly groupUnconfirmed?: true;
}

export type ClaudeCodeAuthCommandResult =
  | (ExitFacts & Readonly<{ kind: 'exited'; stdout: Uint8Array }>)
  | (ExitFacts & Readonly<{ kind: ClaudeCodeAuthCommandStop }>);

export interface ClaudeCodeAuthCommandInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** Keeps stdout up to this budget and stops the command beyond it; without one stdout is discarded. */
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  /** The instance's registry: the command's group stays registered, and owed, until it is confirmed ended. */
  readonly registry?: ClaudeCodeProcessRegistry;
  /** Controlled discovery rechecks authority after all asynchronous work. */
  readonly beforeSpawn?: () => void;
  /** Awaited before the command starts (learning.ts); its own deadline starts with the command. */
  readonly beforeStart?: (signal?: AbortSignal) => Promise<void>;
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // ESRCH: the group has already ended. EPERM on macOS: only exited members remain.
  }
}

export async function runClaudeCodeAuthCommand(input: ClaudeCodeAuthCommandInput): Promise<ClaudeCodeAuthCommandResult> {
  await input.beforeStart?.(input.signal);
  input.beforeSpawn?.();
  return start(input);
}

function start(input: ClaudeCodeAuthCommandInput): Promise<ClaudeCodeAuthCommandResult> {
  if (input.signal?.aborted) {
    return Promise.resolve({ kind: 'aborted', exitCode: null, signal: null, stderrBytes: 0 });
  }
  let child: ChildProcess;
  try {
    child = spawn(input.command, [...input.args], {
      cwd: input.cwd,
      env: { ...input.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      shell: false,
    });
  } catch {
    return Promise.resolve({ kind: 'spawn_failed', exitCode: null, signal: null, stderrBytes: 0 });
  }
  const group = child.pid;
  const registered = group === undefined ? undefined : input.registry?.add(() => killClaudeCodeProcessGroup(group));
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stopped: ClaudeCodeAuthCommandStop | undefined;
    let exit: Readonly<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
    let settling = false;
    const exited = Promise.withResolvers<void>();
    const stdoutEnded = Promise.withResolvers<void>();

    const stop = (kind: ClaudeCodeAuthCommandStop) => {
      if (stopped !== undefined || (exit !== undefined && kind !== 'oversized')) return;
      stopped = kind;
      killGroup(child);
      settle();
    };
    const deadline = setTimeout(() => stop('timeout'), input.timeoutMs);
    const onAbort = () => stop('aborted');
    input.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout!.on('data', (chunk: Buffer) => {
      if (stopped !== undefined || input.maxBytes === undefined) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > input.maxBytes) stop('oversized');
      else chunks.push(chunk);
    });
    for (const event of ['end', 'close', 'error'] as const) child.stdout!.once(event, () => stdoutEnded.resolve());
    child.stderr!.on('data', (chunk: Buffer) => { stderrBytes += chunk.byteLength; });
    child.stderr!.once('error', () => undefined);
    child.once('exit', (code, signal) => {
      exit = { code, signal };
      exited.resolve();
      settle();
    });
    child.once('error', () => {
      if (child.pid !== undefined) return;
      stopped ??= 'spawn_failed';
      exited.resolve();
      settle();
    });

    function settle(): void {
      if (settling) return;
      settling = true;
      void (async () => {
        if (stopped === undefined) {
          let drain: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([stdoutEnded.promise, new Promise<void>((done) => { drain = setTimeout(done, EXIT_OUTPUT_DRAIN_MS); })]);
          clearTimeout(drain);
        }
        await exited.promise;
        clearTimeout(deadline);
        input.signal?.removeEventListener('abort', onAbort);
        const ended = child.pid === undefined || await killClaudeCodeProcessGroup(child.pid);
        registered?.ended(ended);
        child.stdout!.destroy();
        child.stderr!.destroy();
        const facts = { exitCode: exit?.code ?? null, signal: exit?.signal ?? null, stderrBytes, ...(ended ? {} : { groupUnconfirmed: true as const }) };
        resolve(stopped === undefined
          ? { kind: 'exited', ...facts, stdout: Buffer.concat(chunks) }
          : { kind: stopped, ...facts });
      })();
    }
  });
}
