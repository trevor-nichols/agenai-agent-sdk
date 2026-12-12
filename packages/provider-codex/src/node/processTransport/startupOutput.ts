// ------------------------------------------------------------------------------------------------
//                startupOutput.ts - A process's output waits for its own configuration read - Dependencies: credentials, diagnostics
// ------------------------------------------------------------------------------------------------

import { openCodexStderr } from '../credentialStderr.js';
import { codexFailureWithoutExit, type CodexProcessFailure, type CodexProcessFailureObserver, type CodexStderrSink } from '../diagnostics.js';

/** The stderr the process's one hold publishes later; bytes past it are counted and dropped, and the hold goes on. */
const HELD_STDERR_MAX_BYTES = 1024 * 1024;
/** Unpublished context kept on each side of the dropped bytes, longer than any credential Codex is given. */
const HELD_STDERR_CONTEXT_BYTES = 64 * 1024;
/** Stands for the dropped middle, so nothing matches across it. */
const DROPPED_MIDDLE = Buffer.from([0]);

/** Held stderr past the budget: the bytes right after the kept prefix, and a rolling tail before what follows. */
interface DroppedStderr {
  readonly head: Buffer[];
  headBytes: number;
  tail: Buffer[];
  tailBytes: number;
  dropped: number;
}

function dropStderr(dropped: DroppedStderr, chunk: Buffer): void {
  dropped.dropped += chunk.length;
  const head = chunk.subarray(0, Math.max(0, HELD_STDERR_CONTEXT_BYTES - dropped.headBytes));
  if (head.length > 0) {
    dropped.head.push(Buffer.from(head));
    dropped.headBytes += head.length;
  }
  const rest = chunk.subarray(head.length);
  if (rest.length === 0) return;
  dropped.tail.push(Buffer.from(rest.subarray(Math.max(0, rest.length - HELD_STDERR_CONTEXT_BYTES))));
  dropped.tailBytes += Math.min(rest.length, HELD_STDERR_CONTEXT_BYTES);
  while (dropped.tailBytes - dropped.tail[0]!.length >= HELD_STDERR_CONTEXT_BYTES) dropped.tailBytes -= dropped.tail.shift()!.length;
}

export const CODEX_CONFIGURATION_UNREAD_AT_EXIT = 'codex_app_server_configuration_unread_at_exit';

/** Holds startup output and can finish a managed policy read already sent when the process exits. */
export type CodexStartupProtection = boolean | (() => Promise<void> | undefined);

export interface CodexProcessOutputInput {
  readonly awaitConfiguration: CodexStartupProtection;
  readonly sink?: CodexStderrSink;
  readonly report?: CodexProcessFailureObserver;
}

/**
 * One hold per process: from spawn, stderr and diagnostics wait for configuration and managed policy reads, then
 * leave in arrival order through the credential guard with the credentials known. The hold has no timer of its
 * own: before the read is sent the start deadline, an exit or a close ends it, and once it is sent the opening's
 * one timer settles the read. One byte budget covers the whole hold: stderr past it is dropped, counted and kept
 * only as matching context. On exit or close, an outstanding managed read can still learn an accepted response.
 * Output then leaves with `codex_app_server_configuration_unread_at_exit` if the opening never settled.
 */
export function createCodexProcessOutput(input: CodexProcessOutputInput) {
  const { sink, report, awaitConfiguration } = input;
  let awaitingStartup = Boolean(awaitConfiguration);
  let ended = false;
  let finishing = false;
  let closed = false;
  let draining = false;
  let heldBytes = 0;
  let stderrBytes = 0;
  /** Held stderr or a held diagnostic naming a field: output whose content the read could still change. */
  let heldContent = false;
  let dropped: DroppedStderr | undefined;
  const stderr = openCodexStderr(sink);
  const held: (() => void)[] = [];
  const waiting = () => !ended && awaitingStartup;

  function publish(output: () => void, content = false): void {
    if (closed) return;
    if (waiting() || draining) {
      held.push(output);
      heldContent ||= content;
    } else output();
  }

  function release(): void {
    if (waiting() || draining) return;
    draining = true;
    let published = 0;
    try {
      while (!waiting() && published < held.length) held[published++]!();
    } finally {
      held.splice(0, published);
      draining = false;
    }
  }

  const warned = new Set<string>();
  /** Each warning about the process's own read is reported once, whichever path noticed it first. */
  function warn(reason: string): void {
    if (warned.has(reason) || !report) return;
    warned.add(reason);
    publish(() => report(codexFailureWithoutExit(reason, stderrBytes)));
  }

  /** Releases what waited with the credentials known now, then says why the read did not decide it. */
  function endHold(reason: string | undefined, why: () => void): void {
    const warns = reason !== undefined && waiting() && heldContent;
    why();
    release();
    if (warns) warn(reason);
  }

  function finish(): void {
    endHold(awaitingStartup ? CODEX_CONFIGURATION_UNREAD_AT_EXIT : undefined, () => { ended = true; });
  }

  function finishStartup(): void {
    if (finishing) return;
    const pending = waiting() && typeof awaitConfiguration === 'function' ? awaitConfiguration() : undefined;
    if (pending) {
      finishing = true;
      void pending.then(finish, finish);
    } else finish();
  }

  return {
    report(failure: CodexProcessFailure) {
      if (report) publish(() => report(failure), failure.fieldPath !== undefined);
    },
    writeStderr(chunk: Buffer, totalBytes: number) {
      stderrBytes = totalBytes;
      if (!stderr) return;
      if (!waiting()) {
        publish(() => stderr.write(chunk), true);
        return;
      }
      if (!dropped) {
        const kept = chunk.subarray(0, HELD_STDERR_MAX_BYTES - heldBytes);
        if (kept.length > 0) {
          heldBytes += kept.length;
          const copy = Buffer.from(kept);
          publish(() => stderr.write(copy), true);
        }
        if (kept.length === chunk.length) return;
        // The budget never releases anything early: the bytes past it are dropped, and only kept as context.
        const past: DroppedStderr = { head: [], headBytes: 0, tail: [], tailBytes: 0, dropped: 0 };
        dropped = past;
        publish(() => {
          for (const head of past.head) stderr.write(head, false);
          if (past.dropped > past.headBytes + past.tailBytes) stderr.write(DROPPED_MIDDLE, false);
          for (const tail of past.tail) stderr.write(tail, false);
          if (report) report({ ...codexFailureWithoutExit('codex_app_server_held_stderr_truncated', stderrBytes), droppedBytes: past.dropped });
        }, true);
        chunk = chunk.subarray(kept.length);
      }
      dropStderr(dropped, chunk);
    },
    endStderr: () => publish(() => stderr?.end()),
    /** A sent call settled after its caller left: reported even past the close, whose exit may be what settles it. */
    callSettled(failure: CodexProcessFailure) {
      if (!report) return;
      if (closed) report(failure);
      else publish(() => report(failure));
    },
    /** A content-free report about the process's opening read, which the client makes once. */
    notice(reason: string) {
      if (report) publish(() => report(codexFailureWithoutExit(reason, stderrBytes)));
    },
    /** The opening read settled, however it ended: what waited leaves with the credentials known now. */
    settleStartup() {
      awaitingStartup = false;
      release();
    },
    /** Exit and close release held output once any read of an accepted managed response settles. */
    finishStartup,
    /** Once the provider has closed the process, nothing more reaches the application. */
    close() {
      finishStartup();
      publish(() => stderr?.end());
      closed = true;
    },
  };
}
