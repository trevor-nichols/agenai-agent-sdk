// ------------------------------------------------------------------------------------------------
//                index.ts - One private Codex device login or account-bound guest operation
// ------------------------------------------------------------------------------------------------

import { Readable, Writable } from 'node:stream';
import { callCodexApplication } from '../applicationCallbacks.js';
import type { GuestMessage, Purpose } from '../guest/contract.js';
import { acceptIdentity, discardDiagnostics, readFrames } from './protocol.js';

export interface CodexDeviceChallenge {
  readonly verificationUrl: string;
  readonly userCode: string;
}

export interface CodexGuestOptions {
  readonly purpose: Purpose;
  /** Exclusive binary pipes of a fresh, trusted supervisor for this purpose. */
  readonly streams: {
    readonly stdin: Writable;
    readonly stdout: Readable;
    readonly stderr: Readable;
    readonly exit: Promise<
      | Readonly<{ kind: 'exited'; code: number }>
      | Readonly<{ kind: 'signaled'; signal: string }>
      | Readonly<{ kind: 'unavailable'; reason: 'sandbox_stopped' }>
    >;
  };
  /** Stop the entire reservation and settle its streams and exit observation. */
  readonly stop: () => Promise<void>;
  /** Must throw synchronously on mismatch. The guest cannot proceed before this returns. */
  readonly verifyIdentity: (binding: string) => void;
  /** Deliver privately, return after display, and retire the challenge when the signal aborts. */
  readonly onChallenge?: (challenge: CodexDeviceChallenge, signal: AbortSignal) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

type Failure = Extract<GuestMessage, { kind: 'failed' }>['reason'] | 'cleanup_pending';

export class CodexGuestError extends Error {
  constructor(readonly code: Failure) {
    super(`Codex guest operation failed (${code}).`);
    this.name = 'CodexGuestError';
  }
}

// One reservation owns the readers even after a failed attempt. A second caller cannot stop the first.
const claimed = new WeakSet<Readable | Writable>();

/** Resolves only after a verified identity, the supervisor's completion receipt, both EOFs and exit zero. */
export async function runCodexGuest(input: CodexGuestOptions): Promise<void> {
  const { streams: { stdin, stdout, stderr, exit }, purpose, stop, signal, verifyIdentity, onChallenge } = input;
  const pipes = [stdin, stdout, stderr];
  if (pipes.some((pipe) => claimed.has(pipe))) throw new CodexGuestError('unavailable');
  for (const pipe of pipes) claimed.add(pipe);

  const timeoutMs = input.timeoutMs ?? (purpose === 'login' ? 720_000 : 120_000);
  const bounded = Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 2_147_483_647;
  const deadline = bounded ? performance.now() + timeoutMs : 0;
  const display = new AbortController();
  const cleanupFailed = Promise.withResolvers<void>();
  let failure: Failure | undefined;
  let stopping: Promise<void> | undefined;
  let showing: Promise<void> | undefined;
  let admission: Promise<void> | undefined;
  let accepted = false;
  let terminal: Extract<GuestMessage, { kind: 'completed' | 'failed' }> | undefined;

  function interrupt(reason: Failure): void {
    if (failure) return;
    failure = reason;
    display.abort();
    stopping = (async () => {
      try {
        await callCodexApplication(stop);
      } catch {
        // The owner must reconcile. In particular, a failed stop may never supply a leader exit.
        failure = 'cleanup_pending';
        cleanupFailed.resolve();
        for (const pipe of pipes) pipe.destroy();
      }
    })();
  }
  const cancel = () => interrupt('cancelled');
  const unavailable = () => interrupt('unavailable');
  function current(): boolean {
    if (signal?.aborted) cancel();
    if (performance.now() >= deadline) interrupt('expired');
    return !failure;
  }

  async function admit(binding: string): Promise<void> {
    if (showing) await showing;
    if (!current() || terminal) return;
    display.abort();
    if (!current()) return;
    try {
      const result: unknown = callCodexApplication(() => verifyIdentity(binding));
      if (result !== undefined) {
        // TypeScript permits an async implementation of a void callback. Never accept its delayed verdict.
        interrupt('identity_mismatch');
        await result;
        return;
      }
    } catch {
      interrupt('identity_mismatch');
      return;
    }
    if (!current()) return;
    accepted = true;
    await acceptIdentity(stdin);
  }

  function receive(frame: GuestMessage): void {
    if (!current()) return;
    if (terminal) return unavailable();
    switch (frame.kind) {
      case 'challenge': {
        if (purpose !== 'login' || !onChallenge || showing || admission) return unavailable();
        const challenge = Object.freeze({ verificationUrl: frame.verificationUrl, userCode: frame.userCode });
        showing = Promise.resolve(callCodexApplication(() => onChallenge(challenge, display.signal))).catch(unavailable);
        return;
      }
      case 'identity':
        if (admission || (purpose === 'login' && !showing)) return unavailable();
        admission = admit(frame.binding).catch(unavailable);
        return;
      case 'completed':
        if (!accepted || !stdin.writableFinished) return unavailable();
        break;
      case 'failed':
        break;
    }
    terminal = frame;
    display.abort();
  }

  const timer = bounded ? setTimeout(() => interrupt('expired'), timeoutMs) : undefined;
  signal?.addEventListener('abort', cancel, { once: true });
  stdin.on('error', unavailable);
  try {
    if (!bounded
      || !['login', 'verify', 'work', 'logout'].includes(purpose) || (purpose === 'login' && !onChallenge)
      || new Set(pipes).size !== 3 || !(stdin instanceof Writable) || stdin.writableObjectMode
      || [stdout, stderr].some((stream) => !(stream instanceof Readable) || stream.readableObjectMode || stream.readableEncoding !== null)) {
      unavailable();
    }
    current();
    const leader = exit.catch(unavailable);
    const output = readFrames(stdout, receive).then(() => { if (!terminal) unavailable(); }, unavailable);
    const diagnostics = discardDiagnostics(stderr).catch(unavailable);
    await Promise.all([output, diagnostics]);
    const status = await Promise.race([leader, cleanupFailed.promise]);
    if (current() && (!terminal || status?.kind !== 'exited' || status.code !== (terminal.kind === 'completed' ? 0 : 1))) {
      unavailable();
    }
    await Promise.all([showing, admission]);
    current();
    await stopping;
    if (failure) throw new CodexGuestError(failure);
    if (terminal?.kind === 'failed') throw new CodexGuestError(terminal.reason);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    stdin.off('error', unavailable);
    display.abort();
  }
}
