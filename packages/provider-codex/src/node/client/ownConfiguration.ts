// ------------------------------------------------------------------------------------------------
//                ownConfiguration.ts - The one configuration read a process opening sends, and its one wait - Dependencies: transport, unoffered
// ------------------------------------------------------------------------------------------------

import type { CodexJsonValue } from '../protocol.js';
import type { CodexTransportConfiguration } from '../transport.js';
import { codexMethodUnoffered } from './unoffered.js';

/** A process went on without its configuration: the opening read failed, was refused or was not answered in time. */
export const CODEX_CONFIGURATION_UNREAD = 'codex_app_server_configuration_unread';

/**
 * `learned`: Codex's configuration; `unoffered`: a Codex without `config/read`, whose configuration names nothing to
 * learn; `failed`: refused, never run (`Not initialized`), lost, not answered in time, or abandoned.
 */
export type CodexReadOutcome = 'learned' | 'unoffered' | 'failed';

/** A probe needs the configuration its opening could not read. */
export class CodexConfigurationUnreadError extends Error {
  readonly reasonCode = CODEX_CONFIGURATION_UNREAD;

  constructor() {
    super('Codex did not give its configuration when the process opened.');
    this.name = 'CodexConfigurationUnreadError';
  }
}

const closedError = () => new Error('Codex app-server client is closed.');

export interface CodexOpeningRead {
  /**
   * Sends the read once, right after `initialize`, and waits for it and the reads that follow it on one timer started
   * at its send, bounded by the request timeout however long the handshake took. The timer, an abort and the close
   * settle the opening at once, keeping a configuration Codex already gave; anything later is ignored. A read that
   * does not succeed lets the opening go on, with the warning; it never fails the process.
   */
  readonly open: (signal?: AbortSignal) => Promise<void>;
  /** `initialize` failed, so no read is sent: the process goes on with the credentials known, with the warning. */
  readonly abandon: (warn: boolean) => void;
  /** While the read runs, a Codex error waits for it, so the error leaves with whatever it taught. */
  readonly pending: () => Promise<void> | undefined;
  /** The configuration the opening read, or why there is none; never a wait. */
  readonly configuration: (onUnread?: () => void) => CodexJsonValue;
  readonly value: () => CodexJsonValue | undefined;
  /** Once: whether the opening went on without its configuration, so the session's first turn says so. */
  readonly takeUnread: () => boolean;
  /** A turn that took the unread notice never started, so the next one says so instead. */
  readonly returnUnread: () => void;
  /** Ends the read and its timer when the provider closes the client. */
  readonly close: () => void;
}

export function createCodexOpeningRead(input: Readonly<{
  scope: CodexTransportConfiguration | undefined;
  /**
   * Sends `config/read`, whose answer teaches the credentials it names, then reads what that configuration points to;
   * `answered` receives Codex's answer as soon as it arrives, and `report` says something about the configuration
   * unless the opening was abandoned or closed by then.
   */
  send: (cwd: string, signal: AbortSignal, answered: (value: CodexJsonValue) => void, report: (reason: string) => void) => Promise<CodexJsonValue>;
  /** Ends the process's output hold. */
  settled: (outcome: CodexReadOutcome) => void;
  report: (reason: string) => void;
}>): CodexOpeningRead {
  const { scope } = input;
  const done = Promise.withResolvers<void>();
  let state: 'idle' | 'reading' | 'done' = 'idle';
  let outcome: CodexReadOutcome | undefined;
  let config: CodexJsonValue | undefined;
  let refusal: unknown;
  let unread = false;
  let closed = false;
  let quiet = false;
  let controller: AbortController | undefined;
  let timer: NodeJS.Timeout | undefined;

  function settle(result: CodexReadOutcome, value?: CodexJsonValue, error?: unknown): void {
    if (state === 'done') return;
    state = 'done';
    outcome = result;
    config = value;
    refusal = error;
    clearTimeout(timer);
    timer = undefined;
    controller = undefined;
    // An abandoned opening leaves the held output to the close that follows it, which says the read never settled.
    if (!closed && !quiet) {
      input.settled(result);
      if (result === 'failed') {
        unread = true;
        input.report(CODEX_CONFIGURATION_UNREAD);
      }
    }
    done.resolve();
  }

  return Object.freeze<CodexOpeningRead>({
    async open(signal) {
      if (closed) throw closedError();
      if (!scope || state !== 'idle') return;
      state = 'reading';
      const read = new AbortController();
      controller = read;
      // The caller's abort ends the read with it, before its write too; the abandoned opening says nothing about the configuration.
      const onAbort = () => {
        quiet = true;
        read.abort(signal!.reason);
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
      let answer: { readonly value: CodexJsonValue } | undefined;
      const onReadEnded = () => answer ? settle('learned', answer.value) : settle('failed');
      if (read.signal.aborted) onReadEnded();
      else read.signal.addEventListener('abort', onReadEnded, { once: true });
      const waitMs = scope.boundMs;
      if (waitMs !== undefined && !read.signal.aborted) timer = setTimeout(() => read.abort(), Math.max(0, waitMs));
      input.send(scope.cwd, read.signal, (value) => { answer = { value }; }, (reason) => { if (!closed && !quiet) input.report(reason); }).then(
        (value) => settle('learned', value),
        (error: unknown) => settle(codexMethodUnoffered(error, 'config/read') ? 'unoffered' : 'failed', undefined, error),
      );
      try {
        await done.promise;
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
      signal?.throwIfAborted();
      if (closed) throw closedError();
    },
    abandon(warn) {
      if (state !== 'idle') return;
      quiet = !warn;
      settle('failed');
    },
    pending: () => state === 'reading' ? done.promise : undefined,
    configuration(onUnread) {
      if (outcome === 'learned') return config!;
      if (outcome === 'unoffered') throw refusal;
      onUnread?.();
      throw new CodexConfigurationUnreadError();
    },
    value: () => outcome === 'learned' ? config : undefined,
    takeUnread() {
      const taken = unread;
      unread = false;
      return taken;
    },
    returnUnread() {
      unread = true;
    },
    close() {
      closed = true;
      clearTimeout(timer);
      timer = undefined;
      controller?.abort(closedError());
    },
  });
}
