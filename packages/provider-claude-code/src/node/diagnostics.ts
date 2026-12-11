// ------------------------------------------------------------------------------------------------
//                diagnostics.ts - One content-free reporter for every Claude Code process failure (D34)
// ------------------------------------------------------------------------------------------------

import { isAgentRuntimeDeliveryRefusal } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic, ProviderStderrOption } from '@agen-ai/provider-kit';

import type { ClaudeCodeCredentialGuard } from './credentials.js';

/** A provider diagnostic; an additive-field diagnostic also names the field's path. */
/** `operation` and `outcome`: a sent call its caller stopped waiting for, reported once when it settles (a late refusal among them). */
export type ClaudeCodeDiagnostic = ProviderDiagnostic & { readonly fieldPath?: string; readonly operation?: string; readonly outcome?: string };
export type ClaudeCodeDiagnosticObserver = (diagnostic: ClaudeCodeDiagnostic) => void;
export const CLAUDE_CODE_CALLBACK_FAILED = 'claude_code_application_callback_failed';

export interface ClaudeCodeDiagnosticsOptions {
  readonly onDiagnostic?: ClaudeCodeDiagnosticObserver;
  readonly guard?: ClaudeCodeCredentialGuard;
  readonly harnessLogs: readonly string[];
}

/**
 * The result of an application callback, with neither its throw nor a promise it returns rejecting reaching the provider or the
 * process: an observer (diagnostics, stderr, a display policy) never owns the harness. A throw answers `undefined`. `failed` hears
 * the application's own failures only: a delivery the validating runtime refused is the runtime's, for output the application never
 * received, and is never reported as the application's.
 */
export function invokeClaudeCodeCallback<Args extends unknown[]>(
  failed: ((cause: unknown) => void) | undefined, observer: ((...args: Args) => unknown) | undefined, ...args: Args
): unknown {
  const fail = (cause: unknown) => { if (!isAgentRuntimeDeliveryRefusal(cause)) failed?.(cause); };
  try {
    const result = observer?.(...args);
    if (result != null && (typeof result === 'object' || typeof result === 'function')
      && typeof (result as PromiseLike<unknown>).then === 'function') {
      return Promise.resolve(result).catch(fail);
    }
    return result;
  } catch (error) {
    fail(error);
    return undefined;
  }
}

export const claudeCodeCallbackFailure = (options: ClaudeCodeDiagnosticsOptions) => () =>
  emitClaudeCodeDiagnostic(options, { reasonCode: CLAUDE_CODE_CALLBACK_FAILED, exitCode: null,
    signal: null, stderrBytes: 0, harnessLogs: options.harnessLogs });

export function emitClaudeCodeDiagnostic(options: ClaudeCodeDiagnosticsOptions, diagnostic: ClaudeCodeDiagnostic): void {
  invokeClaudeCodeCallback(undefined, options.onDiagnostic, options.guard?.replaceData(diagnostic, 'report') ?? diagnostic);
}

/** Exit facts the SDK states in its own process error; nothing else of its text is kept. */
export function claudeCodeExitFacts(error: unknown): Pick<ProviderDiagnostic, 'exitCode' | 'signal'> {
  const message = error instanceof Error ? error.message : '';
  const code = /exited with code (-?\d+)/u.exec(message)?.[1];
  const signal = /signal (SIG[A-Z0-9]+)/u.exec(message)?.[1];
  return { exitCode: code === undefined ? null : Number(code), signal: signal ?? null };
}

/** The most guarded stderr one process holds: reaching it, what it held leaves through the guard with what is known then. */
export const CLAUDE_CODE_HELD_STDERR_MAX_BYTES = 1024 * 1024;

/**
 * Why a process's MCP report is missing: its status reply failed, or the SDK offers no such call (`failed`, `absent`); it was still
 * pending when its hold was released, at the deadline or the bound (`pending`); or a child it spawned ended before it answered
 * (`exited`).
 */
export type ClaudeCodeReportMissing = 'failed' | 'absent' | 'pending' | 'exited';

/**
 * One reporter per Claude Code process: counts stderr bytes, forwards chunks only when the `stderr`
 * option asks for them, and reports the process's failure exactly once. With `hold`, guarded stderr waits from spawn until
 * `settle` (the wait for Claude's report ended) or `finish`, then leaves in arrival order, unaltered but for the guard's
 * replacements; reaching its bound, `onHoldExceeded` hears of it first, and it leaves at once. Every guarded release (what was held,
 * each later chunk, and the guard's held-back tail at the end) leaves only after a classification of the process's `inputs`
 * (processInputs.ts) as they are when it leaves, classifying again if an input arrived meanwhile; one whose last classification
 * still covers every input leaves at once. A classification that fails lets the bytes go with what is known, and the process hears
 * once that values are pending. The process's status reply is
 * told by `statusSettled`, what the report's reader still waits for by `waiting`, its read's end by `reportRead`, a child it spawned
 * by `spawned`. Before any byte leaves, what the release leaves unprotected is heard, once per process: why it went on without the
 * status reply (`onReportMissing`), values an input not yet read decides (`onValuesPending`), and servers whose left-out fields only
 * a definition not yet read supplies (`onFieldsPending`).
 */
export function createClaudeCodeProcessReporter(options: ClaudeCodeDiagnosticsOptions & {
  readonly stderr?: ProviderStderrOption;
  readonly hold?: boolean;
  readonly onHoldExceeded?: () => void;
  readonly onReportMissing?: (why: ClaudeCodeReportMissing) => void;
  readonly onValuesPending?: () => void;
  readonly onFieldsPending?: () => void;
  /** The process's inputs (processInputs.ts): `classify` runs the reader over them; `current` says the last run still covers them. */
  readonly inputs?: Readonly<{ classify: () => Promise<unknown>; current: () => boolean }>;
}) {
  let stderrBytes = 0;
  let reported = false;
  const forward = options.stderr;
  const failed = claudeCodeCallbackFailure(options);
  const guarded = typeof forward === 'function' && options.guard
    ? options.guard.protectStderr((chunk) => invokeClaudeCodeCallback(failed, forward, chunk))
    : undefined;
  let holding = options.hold === true && guarded !== undefined;
  let held: Uint8Array[] = [];
  let heldBytes = 0;
  let status: 'pending' | 'reported' | 'missing' = 'pending';
  /** What the report's reader still waits for, until its read ends. */
  let reply = { pending: false, lookup: false };
  let child = false;
  const missing = (why: ClaudeCodeReportMissing) => {
    if (status === 'missing') return;
    status = 'missing';
    options.onReportMissing?.(why);
  };
  const write = (chunk: Uint8Array) => {
    try {
      guarded?.write(chunk);
    } catch {
      // The application's stderr observer does not own the harness.
    }
  };
  /** Values an input not yet read decides, or a classification that failed: the process hears it once, whichever finds it first. */
  let valuesTold = false;
  const valuesPending = () => {
    if (valuesTold) return;
    valuesTold = true;
    options.onValuesPending?.();
  };
  /** Guarded deliveries in order: each waits for the process's inputs to be classified, unless the last classification covers them. */
  let queue: Promise<void> | undefined;
  const deliver = (send: () => void): Promise<void> => {
    const inputs = options.inputs;
    if (queue === undefined && (!inputs || inputs.current())) {
      send();
      return Promise.resolve();
    }
    const next: Promise<void> = (queue ?? Promise.resolve()).then(async () => {
      while (inputs && !inputs.current()) {
        if (!await inputs.classify().then(() => true, () => false)) {
          valuesPending();
          break;
        }
      }
      send();
    });
    queue = next;
    void next.then(() => { if (queue === next) queue = undefined; });
    return next;
  };
  /** Releases what was held, once, saying first what is unprotected: `why`, a status still pending at the deadline or the bound. */
  const release = (why?: 'pending'): Promise<void> => {
    if (!holding) return queue ?? Promise.resolve();
    holding = false;
    const chunks = held;
    held = [];
    return deliver(() => {
      if (why && status === 'pending') missing(why);
      if (reply.pending) valuesPending();
      if (reply.lookup) options.onFieldsPending?.();
      for (const chunk of chunks) write(chunk);
    });
  };
  /** Claude Code's stderr bytes as its process wrote them (text only from a caller that has no bytes). */
  const onStderr = (data: string | Uint8Array) => {
    const chunk = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    stderrBytes += chunk.byteLength;
    if (guarded && holding) {
      // A chunk past the bound leaves with what was held, after it.
      held.push(Buffer.from(chunk));
      heldBytes += chunk.byteLength;
      if (heldBytes < CLAUDE_CODE_HELD_STDERR_MAX_BYTES) return;
      options.onHoldExceeded?.();
      void release('pending');
      return;
    }
    try {
      if (forward === 'inherit') process.stderr.write(chunk);
      else if (guarded) void deliver(() => write(chunk));
      else if (typeof forward === 'function') invokeClaudeCodeCallback(failed, forward, chunk);
    } catch {
      // The application's stderr observer does not own the harness.
    }
  };
  return Object.freeze({
    onStderr,
    stderrBytes: () => stderrBytes,
    /** Claude's status reply settled: with the servers it loaded, or missing. */
    statusSettled(outcome: 'reported' | 'failed' | 'absent'): void {
      if (outcome !== 'reported') missing(outcome);
      else if (status === 'pending') status = 'reported';
    },
    /** What the report's reader still waits for: values an input not yet read decides, and fields only a definition supplies. */
    waiting(state: Readonly<{ pending: boolean; lookup: boolean }>): void {
      reply = { pending: state.pending, lookup: state.lookup };
    },
    /** The read of Claude's report ended, everything it found learned. */
    reportRead(): void {
      reply = { pending: false, lookup: false };
    },
    /** A child process was spawned: one that ends before Claude answers its status read went on without it. */
    spawned(): void {
      child = true;
    },
    /** The wait for Claude's report ended: what waited leaves through the guard with what is known now; resolves once it has. */
    settle(): Promise<void> {
      if (status === 'pending') missing('pending');
      return release('pending');
    },
    fail(reasonCode: string, cause?: unknown): void {
      if (reported) return;
      reported = true;
      const facts = cause !== null && typeof cause === 'object' && 'exitCode' in cause && 'signal' in cause
        ? cause as Pick<ProviderDiagnostic, 'exitCode' | 'signal'> : claudeCodeExitFacts(cause);
      emitClaudeCodeDiagnostic(options, {
        reasonCode, exitCode: facts.exitCode, signal: facts.signal, stderrBytes, harnessLogs: options.harnessLogs,
      });
    },
    /** The process ended: what is held leaves, then the guarded stream's held-back tail, on the same ordered path; resolves once both have. */
    finish(): Promise<void> {
      if (status === 'pending' && (child || (holding && heldBytes > 0))) missing('exited');
      void release();
      return deliver(() => { try { guarded?.finish(); } catch { /* The observer does not own cleanup. */ } });
    },
  });
}

export type ClaudeCodeProcessReporter = ReturnType<typeof createClaudeCodeProcessReporter>;
