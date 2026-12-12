// ------------------------------------------------------------------------------------------------
//                nativeProcess.ts - One `opencode serve` child process and its process group
// ------------------------------------------------------------------------------------------------

import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import type { ProviderStderrOption } from '@agen-ai/provider-kit';

import { observeOpenCodeApplication } from './applicationCallbacks.js';
import type { OpenCodeCredentialGuard } from './credentials.js';
import { createOpenCodeHeldStream } from './credentialStream.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface OpenCodeProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface OpenCodeProcess {
  readonly pid: number;
  /** The loopback origin OpenCode reported it listens on. */
  readonly listening: Promise<string>;
  readonly exited: Promise<OpenCodeProcessExit>;
  readonly assertAlive: () => void;
  /** Bytes OpenCode wrote to stdout and stderr. The provider drains both pipes and keeps none of the text. */
  readonly outputBytes: () => Readonly<{ stdout: number; stderr: number }>;
  readonly terminate: () => Promise<void>;
}

export interface StartOpenCodeProcessInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly startTimeoutMs: number;
  readonly signal?: AbortSignal;
  /** Drained and counted by default; `'inherit'` and a callback get the text with `credentials` replaced. */
  readonly stderr?: ProviderStderrOption;
  readonly credentials?: OpenCodeCredentialGuard;
  /** Bytes of stderr past the held bound, never forwarded; called where forwarding resumes, before what follows. */
  readonly onStderrWithheld?: (bytes: number) => void;
  readonly onApplicationFailure?: (reasonCode: string) => void;
  readonly terminationGraceMs?: number;
  readonly terminationKillWaitMs?: number;
  readonly spawner?: (command: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => ChildProcess;
  readonly signalProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
}

export class OpenCodeProcessError extends Error {
  constructor(readonly reasonCode: string) {
    super('OpenCode process failed.');
    this.name = 'OpenCodeProcessError';
  }
}

// ------------------------------------------------------------------------------------------------
//                Helpers
// ------------------------------------------------------------------------------------------------

/** OpenCode starts its tools, shells and MCP servers in its process group; stopping the session stops them. */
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

/** The first stdout line OpenCode prints names the address; nothing past this bound is read as text. */
const LISTENING_SCAN_BYTES = 8 * 1_024;
const LISTENING_PATTERN = /server listening on (http:\/\/127\.0\.0\.1:(\d{1,5}))\/?(?:\s|$)/u;
/** Stderr waiting for the credential set to be learned or refreshed, at most. */
export const OPENCODE_STDERR_HELD_BYTES = 1_024 * 1_024;
/** OpenCode's shutdown grace after `SIGTERM`, and the wait for its exit after `SIGKILL`, by default. */
export const OPENCODE_TERMINATION_GRACE_MS = 5_000;
export const OPENCODE_TERMINATION_KILL_WAIT_MS = 2_000;
/**
 * Of the stderr left out past that bound, each edge the matcher still reads: a protected value no longer than this
 * that the cut splits, or that ends or begins the text left out, resolves as in OpenCode's whole output.
 */
const OPENCODE_STDERR_EDGE_CHARACTERS = 1_024 * 1_024;

// ------------------------------------------------------------------------------------------------
//                Process Lifecycle
// ------------------------------------------------------------------------------------------------

export function startOpenCodeProcess(input: StartOpenCodeProcessInput): OpenCodeProcess {
  input.signal?.throwIfAborted();
  const stderr = input.stderr ?? 'ignore';
  const child = (input.spawner ?? spawn)(input.command, [...input.args], {
    cwd: input.cwd,
    env: input.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
    windowsHide: true,
    shell: false,
  });
  const exit = Promise.withResolvers<OpenCodeProcessExit>();
  const listening = Promise.withResolvers<string>();
  void listening.promise.catch(() => undefined);
  let exited = false;
  child.once('error', () => {
    exited = true;
    listening.reject(new OpenCodeProcessError('opencode_process_spawn_failed'));
    exit.reject(new OpenCodeProcessError('opencode_process_spawn_failed'));
  });
  child.once('exit', (code, signal) => {
    exited = true;
    listening.reject(new OpenCodeProcessError('opencode_process_exited_during_startup'));
    exit.resolve(Object.freeze({ code, signal }));
  });
  void exit.promise.catch(() => undefined);
  if (!child.stdout || !child.stderr) {
    child.kill('SIGKILL');
    throw new OpenCodeProcessError('opencode_process_stdio_unavailable');
  }
  const pid = child.pid ?? 0;
  const bytes = { stdout: 0, stderr: 0 };
  let scan = '';
  let scanning = true;
  child.stdout.on('data', (chunk: Buffer) => {
    bytes.stdout += chunk.length;
    if (!scanning) return;
    scan += chunk.toString('utf8');
    const match = LISTENING_PATTERN.exec(scan);
    if (match && Number(match[2]) > 0 && Number(match[2]) < 65_536) {
      scanning = false;
      scan = '';
      listening.resolve(match[1]!);
    } else if (Buffer.byteLength(scan) > LISTENING_SCAN_BYTES) {
      scanning = false;
      scan = '';
      listening.reject(new OpenCodeProcessError('opencode_process_listening_unreported'));
    }
  });
  const forward = (text: string) => {
    if (!text) return;
    if (stderr === 'inherit') process.stderr.write(text);
    else if (typeof stderr === 'function') {
      void observeOpenCodeApplication(() => stderr(Buffer.from(text, 'utf8')), input.onApplicationFailure);
    }
  };
  const decoder = new StringDecoder('utf8');
  const pipe = createOpenCodeHeldStream();
  /**
   * The pipe is one native value: a credential split across chunks is replaced once whole, a held tail settled at its end
   * (D56). Text that arrives while the credential set is being learned or refreshed waits for it, and later text waits
   * behind it. At most `OPENCODE_STDERR_HELD_BYTES` wait to be forwarded: the rest is left out and counted, yet matched
   * (each edge of it), so the cut never ends the value and a run across it is judged as in OpenCode's whole output.
   */
  let waiting: Promise<void> | undefined;
  let held = 0;
  type LeftOut = { head?: string; tail: string; bytes: number };
  let left: LeftOut | undefined;
  const pass = (chunk: string, ending: boolean) => {
    const { credentials } = input;
    if (!credentials) return forward(chunk);
    const ends = () => (ending ? credentials.settle(pipe).text + credentials.end(pipe).text : '');
    if (waiting === undefined && credentials.refreshed() === undefined) return forward(credentials.hold(pipe, chunk).text + ends());
    const later = (step: () => void) => {
      const next: Promise<void> = (waiting ?? Promise.resolve()).then(() => credentials.refreshed()).then(step);
      waiting = next;
      void next.then(() => { if (waiting === next) waiting = undefined; });
    };
    const size = Buffer.byteLength(chunk);
    if (left || held + size > OPENCODE_STDERR_HELD_BYTES) {
      if (!left) {
        const cut: LeftOut = left = { tail: '', bytes: 0 };
        later(() => {
          left = undefined;
          input.onStderrWithheld?.(cut.bytes);
          forward(credentials.withhold(pipe, (cut.head ?? '') + cut.tail).text);
        });
      }
      left.bytes += size;
      left.tail += chunk;
      if (left.head === undefined && left.tail.length > 2 * OPENCODE_STDERR_EDGE_CHARACTERS) left.head = left.tail.slice(0, OPENCODE_STDERR_EDGE_CHARACTERS);
      if (left.head !== undefined) left.tail = left.tail.slice(-OPENCODE_STDERR_EDGE_CHARACTERS);
      if (ending) later(() => forward(ends()));
      return;
    }
    held += size;
    later(() => {
      held -= size;
      forward(credentials.hold(pipe, chunk).text + ends());
    });
  };
  child.stderr.on('data', (chunk: Buffer) => {
    bytes.stderr += chunk.length;
    if (stderr !== 'ignore') pass(decoder.write(chunk), false);
  });
  child.stderr.once('close', () => { if (stderr !== 'ignore') pass(decoder.end(), true); });
  const deadline = setTimeout(() => listening.reject(new OpenCodeProcessError('opencode_process_start_timeout')), input.startTimeoutMs);
  const abort = () => listening.reject(new OpenCodeProcessError('opencode_process_start_aborted'));
  input.signal?.addEventListener('abort', abort, { once: true });
  void listening.promise.finally(() => {
    clearTimeout(deadline);
    input.signal?.removeEventListener('abort', abort);
    scanning = false;
    scan = '';
  }).catch(() => undefined);

  const signalProcessGroupOf = input.signalProcessGroup ?? signalProcessGroup;
  /** macOS answers EPERM for a group whose remaining members are all zombies; a running OpenCode is signalled itself. */
  const signalGroup = (signal: NodeJS.Signals) => {
    if (pid <= 0) return;
    try {
      signalProcessGroupOf(pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      if (!exited) child.kill(signal);
    }
  };
  let termination: Promise<void> | null = null;

  return Object.freeze({
    pid,
    listening: listening.promise,
    exited: exit.promise,
    assertAlive() {
      if (exited) throw new OpenCodeProcessError('opencode_process_exited');
    },
    outputBytes: () => Object.freeze({ ...bytes }),
    terminate() {
      termination ??= (async () => {
        if (exited) {
          signalGroup('SIGKILL');
          return;
        }
        signalGroup('SIGTERM');
        if (await waitFor(exit.promise, input.terminationGraceMs ?? OPENCODE_TERMINATION_GRACE_MS)) {
          signalGroup('SIGKILL');
          return;
        }
        signalGroup('SIGKILL');
        if (!await waitFor(exit.promise, input.terminationKillWaitMs ?? OPENCODE_TERMINATION_KILL_WAIT_MS)) {
          throw new OpenCodeProcessError('opencode_process_termination_failed');
        }
      })().then(() => {
        // A process that left OpenCode's group may still hold the pipes; the provider stops reading them.
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, (error: unknown) => {
        termination = null;
        throw error;
      });
      return termination;
    },
  });
}
