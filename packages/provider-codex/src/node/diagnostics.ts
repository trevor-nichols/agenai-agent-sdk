// ------------------------------------------------------------------------------------------------
//                diagnostics.ts - Codex process failures and stderr routing (D34)
// ------------------------------------------------------------------------------------------------

import type { ProviderStderrOption } from '@agen-ai/provider-kit';

import { invokeCodexCallback, notifyCodexObserver } from './applicationCallbacks.js';
import type { CodexProviderDiagnostic } from './options.js';

/** What the transport knows when a Codex process fails; it never holds stderr text. */
export interface CodexProcessFailure {
  readonly reasonCode: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stderrBytes: number;
  readonly fieldPath?: readonly string[];
  /** Held stderr past the budget, counted and never published. */
  readonly droppedBytes?: number;
  /** The native method of a sent call that settled after its caller stopped waiting. */
  readonly operation?: string;
}

export type CodexProcessFailureObserver = (failure: CodexProcessFailure) => void;
export type CodexStderrSink = (chunk: Uint8Array) => void;

/** A failure no process exit explains: discovery, a spawn that threw, a timeout, or a close that could not stop Codex. */
export function codexFailureWithoutExit(reasonCode: string, stderrBytes = 0): CodexProcessFailure {
  return { reasonCode, exitCode: null, signal: null, stderrBytes };
}

/**
 * The only path from a Codex process attempt to `onDiagnostic`. The failure that ends the attempt (discovery,
 * spawn, exit, broken output, start timeout) is reported once, and whatever follows from it, such as the exit a
 * kill causes, is not; a teardown that cannot stop Codex is reported once, however often its close is retried.
 */
export interface CodexProcessFailureReporter {
  /** False once an earlier failure ended the attempt: this one follows from it and is not reported. */
  readonly end: (failure: CodexProcessFailure) => boolean;
  readonly teardownFailed: (failure: CodexProcessFailure) => void;
  /** Codex added a message kind or field; the connection stays open and the addition is reported. */
  readonly messageIgnored: (failure: CodexProcessFailure) => void;
  /** A turn waits for Codex to end an earlier turn it still runs; each waiting turn is reported once. */
  readonly turnWaitingForPrevious: (failure: CodexProcessFailure) => void;
  /** Codex did not answer work after its handshake in time; the process stays open and one report says so. */
  readonly requestTimedOut: (failure: CodexProcessFailure) => void;
}

export function createCodexProcessFailureReporter(observer: CodexProcessFailureObserver | undefined): CodexProcessFailureReporter {
  let ended = false;
  let teardownReported = false;
  const ignoredReported = new Set<string>();
  let timeoutReported = false;
  return Object.freeze({
    end(failure: CodexProcessFailure) {
      if (ended) return false;
      ended = true;
      observer?.(failure);
      return true;
    },
    teardownFailed(failure: CodexProcessFailure) {
      if (teardownReported) return;
      teardownReported = true;
      observer?.(failure);
    },
    messageIgnored(failure: CodexProcessFailure) {
      const key = JSON.stringify([failure.reasonCode, failure.fieldPath]);
      if (ignoredReported.has(key)) return;
      ignoredReported.add(key);
      observer?.(failure);
    },
    turnWaitingForPrevious(failure: CodexProcessFailure) {
      observer?.(failure);
    },
    requestTimedOut(failure: CodexProcessFailure) {
      if (ended || timeoutReported) return;
      timeoutReported = true;
      observer?.(failure);
    },
  });
}

/** `ignore` drains and counts; `inherit` also writes each chunk to this process's stderr; a callback gets each raw chunk. */
export function createCodexStderrSink(option: ProviderStderrOption | undefined, report = () => {}): CodexStderrSink | undefined {
  if (option === undefined || option === 'ignore') return undefined;
  if (option === 'inherit') return (chunk) => { process.stderr.write(chunk); };
  return (chunk) => { void invokeCodexCallback(() => option(chunk), report); };
}

/** Each failure reaches `onDiagnostic` once, with the harness's log location; the callback cannot throw into Codex's lifecycle. */
export function createCodexFailureObserver(input: Readonly<{
  onDiagnostic?: (diagnostic: CodexProviderDiagnostic) => void;
  harnessLogs: () => readonly string[];
  guardFieldName?: (name: string) => string;
}>): CodexProcessFailureObserver | undefined {
  const onDiagnostic = input.onDiagnostic;
  if (!onDiagnostic) return undefined;
  return (failure) => notifyCodexObserver(() => {
    const { fieldPath, ...details } = failure;
    return onDiagnostic(Object.freeze({
      ...details,
      ...(fieldPath === undefined ? {} : { fieldPath: Object.freeze(fieldPath.map((name) => input.guardFieldName?.(name) ?? name)) }),
      harnessLogs: Object.freeze([...input.harnessLogs()]),
    }));
  });
}
