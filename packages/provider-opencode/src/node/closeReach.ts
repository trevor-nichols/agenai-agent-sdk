// ------------------------------------------------------------------------------------------------
//                closeReach.ts - Every request of close's, its server reached again until close's deadline (item 7) - Dependencies: materializationRuntime
// ------------------------------------------------------------------------------------------------

import { OpenCodeServerError } from './diagnostics.js';
import type { OpenCodeEffectiveSettings } from './effectiveSettings.js';
import type { OpenCodeMaterialization, OpenCodeMaterializationRuntime } from './materializationRuntime.js';
import { OpenCodeSessionRuntimeError } from './sessionBinding.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from './transport/client.js';

/** The pause between two reaches that found no server, doubling up to `OPENCODE_REACH_PAUSE_MAX_MS`. */
export const OPENCODE_REACH_PAUSE_MS = 50;
export const OPENCODE_REACH_PAUSE_MAX_MS = 500;

/** A request of close's that its server's loss left unanswered: close's job runs again on the server reached again. */
export class OpenCodeServerGoneError extends Error {
  constructor(options?: ErrorOptions) {
    super('The OpenCode server close was using is gone.', options);
    this.name = 'OpenCodeServerGoneError';
  }
}

const alive = (materialization: OpenCodeMaterialization) => {
  try {
    materialization.assertAlive();
    return true;
  } catch {
    return false;
  }
};
/** A request whose connection was refused, lost or stopped before an answer (no status); a timeout is no disconnection. */
const disconnected = (error: unknown) => error instanceof OpenCodeTransportError && error.diagnostics.status === undefined
  && (error.category === 'unavailable' || error.category === 'canceled');
/**
 * A start OpenCode itself refused, which no later reach changes: the session it does not hold (`404`), another refusal
 * before effect, a session it answered as another, or a runtime already disposed.
 */
function refused(error: unknown): boolean {
  if (error instanceof OpenCodeSessionRuntimeError) return true;
  const status = error instanceof OpenCodeTransportError ? error.diagnostics.status : undefined;
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}
/** An OpenCode the provider could not stop, its stop escalated and waited already: close ends, the next close or disposal stops it again. */
const unstoppable = (error: unknown) => error instanceof OpenCodeServerError && error.reasonCode === 'opencode_process_termination_failed';
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(done, ms);
  function done() {
    clearTimeout(timer);
    signal.removeEventListener('abort', done);
    resolve();
  }
  signal.addEventListener('abort', done, { once: true });
});

/**
 * Close's server for the put-back: the live one, the one a start in flight brings up, or close's own start (spawned) or
 * attachment, reached again, after a pause, until close's deadline, which alone ends the trying. Each reach reads
 * OpenCode's catalogs again, so a setting found absent goes back to OpenCode's own default as it is now. `deadline` is
 * read as each reach begins: a retried close brings a deadline of its own.
 */
export function createOpenCodeCloseReach(input: Readonly<{ runtime: OpenCodeMaterializationRuntime; nativeSessionId: string; deadline: () => AbortSignal }>) {
  let read: OpenCodeEffectiveSettings | undefined;
  return Object.freeze({
    /** The catalogs as close read them, once it reached the session. */
    effective: () => read,
    async reach(): Promise<OpenCodeMaterialization> {
      for (let wait = OPENCODE_REACH_PAUSE_MS; ; wait = Math.min(2 * wait, OPENCODE_REACH_PAUSE_MAX_MS)) {
        const deadline = input.deadline();
        deadline.throwIfAborted();
        // Only a start OpenCode never answered is tried again: one it refused (`refused`) ends the trying.
        const materialization = input.runtime.current() ?? await input.runtime.ensureStarted({ nativeSessionId: input.nativeSessionId, signal: deadline })
          .catch((error: unknown) => {
            if (refused(error)) throw error;
            return undefined;
          });
        if (materialization) {
          try {
            read = await materialization.refreshSettings();
            return materialization;
          } catch {
            // Catalogs unread from a server that is still there: what it reported before stands.
            if (alive(materialization) && !await materialization.lost()) {
              read = materialization.effective();
              return materialization;
            }
          }
          await input.runtime.stopCurrent(materialization.revision, undefined, input.runtime.cleanupWrites).catch(() => undefined);
        }
        await pause(wait, deadline);
      }
    },
    /**
     * One of close's steps (the turn's interrupt, the teardown's withdrawals, reads, interrupts and release), done again
     * whenever it failed, after a pause, until close's deadline: an attached server reached again at its address, a
     * spawned one's exit having ended its work. As with a reach, only a refusal OpenCode gave ends the trying sooner.
     */
    async again<T>(step: () => Promise<T>): Promise<T> {
      for (let wait = OPENCODE_REACH_PAUSE_MS; ; wait = Math.min(2 * wait, OPENCODE_REACH_PAUSE_MAX_MS)) {
        try {
          return await step();
        } catch (error) {
          if (input.deadline().aborted || [error, error instanceof Error ? error.cause : undefined].some((cause) => refused(cause) || unstoppable(cause))) throw error;
        }
        await pause(wait, input.deadline());
      }
    },
    /**
     * `client` (`materialization`'s), a request its server's observed exit left unanswered rejecting with
     * `OpenCodeServerGoneError`, `gone` told first: the server ended (exited, or an attached connection released), or the
     * request's connection was refused or lost while the server is failing. A read that timed out, or the server's event
     * stream lost alone, leaves the server in use: what OpenCode has yet to answer settles only by its answer or its exit.
     */
    client(materialization: OpenCodeMaterialization, client: Pick<OpenCodeHttpClient, 'request'> = materialization.client,
      gone?: () => void): Pick<OpenCodeHttpClient, 'request'> {
      return Object.freeze({
        async request<T>(request: Parameters<OpenCodeHttpClient['request']>[0]) {
          const ended = materialization.ended.then(() => { throw new OpenCodeServerGoneError(); });
          void ended.catch(() => undefined);
          try {
            return await Promise.race([client.request<T>(request), ended]);
          } catch (error) {
            if (error instanceof OpenCodeServerGoneError) {
              gone?.();
              throw error;
            }
            if (disconnected(error) && await materialization.lost()) {
              gone?.();
              throw new OpenCodeServerGoneError({ cause: error });
            }
            throw error;
          }
        },
      });
    },
    gone: (error: unknown) => error instanceof OpenCodeServerGoneError,
  });
}
