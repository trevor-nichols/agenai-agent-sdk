// ------------------------------------------------------------------------------------------------
//                sessionOwner.ts - One owner per provider session: admission, acquisitions, dispatch and receipts, one close (item 7) - Dependencies: materializationRuntime
// ------------------------------------------------------------------------------------------------

import { openCodeCallerWait, type OpenCodeOutcome } from './joinedCalls.js';
import { createOpenCodeCleanupOwner } from './cleanupOwner.js';
import { OPENCODE_SERVER_START_TIMEOUT_MS } from './constants.js';
import { openCodeDeadlineFailure } from './instanceBoundary.js';
import type { OpenCodeMaterialization, OpenCodeMaterializationRuntime } from './materializationRuntime.js';
import { OPENCODE_SESSION_STOPPED, openCodeStopCaused } from './sessionStop.js';
import type { OpenCodeHttpClient, OpenCodeRequest } from './transport/client.js';
import { openCodeOwed } from './owedWork.js';

/** Close's one deadline by default: two server starts, as one reopen may need a second. */
export const OPENCODE_CLOSE_DEADLINE_MS = 2 * OPENCODE_SERVER_START_TIMEOUT_MS;

export class OpenCodeProviderSessionError extends Error {
  constructor(readonly reasonCode: string, options?: ErrorOptions) {
    super('The OpenCode provider session rejected the request.', options);
    this.name = 'OpenCodeProviderSessionError';
  }
}

/**
 * Work the session admitted: a turn, an operation or a selection (one at a time), a control of the running turn or a
 * subagent, or a read. Reserved synchronously as it is asked, before any await or callback, and revoked by its caller's
 * stop or, unsent, by close.
 */
export interface OpenCodeReservation {
  readonly kind: 'turn' | 'operation' | 'selection' | 'control' | 'read';
  readonly signal: AbortSignal;
  /** Whether a request of this work that may change OpenCode's state was handed to the transport. */
  readonly dispatched: () => boolean;
  readonly revoke: (reason?: unknown) => void;
  readonly release: () => void;
  /** Settles once the work is released. */
  readonly released: Promise<void>;
}

type Phase = 'open' | 'closing' | 'closed';
/**
 * Close's work, started once: `done` settles as it ends, however late; `expired` decides close's outcome when its
 * deadline came first (what it reports, and whether close fails), the work going on.
 */
export interface OpenCodeCloseWork {
  readonly done: Promise<void>;
  readonly expired: () => void;
}
type Held = OpenCodeReservation & Readonly<{ abort: (reason?: unknown) => void; mark: () => void; after?: Promise<void> }>;
const EXCLUSIVE = new Set<OpenCodeReservation['kind']>(['turn', 'operation', 'selection']);
const WRITES = new Set<OpenCodeRequest['method']>(['POST', 'PATCH', 'PUT', 'DELETE']);

/**
 * The provider session's one owner. Admission closes once, irreversibly; every server
 * the session's work needs is acquired through it; every request that may change OpenCode's state is authorized as it
 * is handed to the transport, with nothing awaited in between, and its answer is collected as a receipt close settles.
 */
export function createOpenCodeSessionOwner(input: Readonly<{ runtime: Pick<OpenCodeMaterializationRuntime, 'ensureStarted' | 'owed' | 'observeCleanup' | 'cleanupWrites'>; nativeSessionId: string; deadlineMs?: number }>) {
  let phase: Phase = 'open';
  let exclusive: OpenCodeReservation | undefined;
  /** Close's work, asked by the attempt that starts it. */
  let body: (() => OpenCodeCloseWork) | undefined;
  /** Aborts as close begins: what waits on the application (a compaction handing it output) stops waiting. */
  const closing = new AbortController();
  const reservations = new Set<Held>();
  const receipts = new Set<Promise<unknown>>();
  const closed = () => new OpenCodeProviderSessionError(OPENCODE_SESSION_STOPPED);
  let observedAttempt: Promise<void> | undefined;
  /** One outcome per close attempt, which its callers who left are owed once, whichever of close's writes settles (09:37). */
  const outcomes = new WeakMap<Promise<void>, OpenCodeOutcome>();
  const closer = createOpenCodeCleanupOwner<OpenCodeCloseWork>({
    join: 'attempt',
    deadlineMs: () => input.deadlineMs ?? OPENCODE_CLOSE_DEADLINE_MS,
    announce(reason) {
      phase = 'closing';
      if (!closing.signal.aborted) closing.abort(reason);
      for (const reservation of [...reservations]) reservation.revoke(reason);
    },
    start: () => {
      const work = body!();
      void work.done.then(() => { phase = 'closed'; }, () => undefined);
      return work;
    },
    // The boundary's wait for a refresh ends at the deadline too.
    classify: ({ error, bound }) => {
      return openCodeDeadlineFailure(openCodeOwed(error, input.runtime.owed().operations), bound);
    },
    succeeded: () => { phase = 'closed'; },
  });

  function reserve(kind: OpenCodeReservation['kind'], callerSignal?: AbortSignal): OpenCodeReservation {
    if (phase !== 'open') throw closed();
    callerSignal?.throwIfAborted();
    // Work already stopped (a turn whose reader left) only finishes its native cleanup: the next waits for it in `acquire`.
    const previous = EXCLUSIVE.has(kind) ? exclusive : undefined;
    if (previous && !previous.signal.aborted) throw new OpenCodeProviderSessionError('opencode_session_busy');
    const controller = new AbortController();
    const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
    const released = Promise.withResolvers<void>();
    let sent = false;
    const reservation: Held = Object.freeze({
      kind, signal, released: released.promise,
      dispatched: () => sent,
      abort: (reason?: unknown) => controller.abort(reason ?? closed()),
      revoke: (reason?: unknown) => { if (!sent) controller.abort(reason ?? closed()); },
      release: () => {
        reservations.delete(reservation);
        if (exclusive === reservation) exclusive = undefined;
        released.resolve();
      },
      mark: () => { sent = true; },
      ...(previous ? { after: previous.released } : {}),
    });
    reservations.add(reservation);
    if (EXCLUSIVE.has(kind)) exclusive = reservation;
    return reservation;
  }

  /**
   * The synchronous check at the dispatch point: the session open (or close's own work), the reservation held and, but
   * for its own cleanup (a stopped plan turn putting plan mode back), unrevoked.
   */
  function authorize(reservation: OpenCodeReservation | 'close', cleanup = false): void {
    if (reservation === 'close') {
      if (phase !== 'closing' || closer.deadline()?.aborted) throw closed();
      return;
    }
    const held = [...reservations].find((entry) => entry === reservation);
    if (phase !== 'open' || !held) throw closed();
    if (!cleanup) held.signal.throwIfAborted();
    held.mark();
  }

  /**
   * `send`, authorized at once and handed over with nothing in between; its answer, and the exchange of each write it
   * tells (`answered`), which its caller's abort leaves on the wire, are a receipt close settles before it stops the
   * session's work. The transport keeps each write owed until it settles.
   */
  function dispatch<T>(reservation: OpenCodeReservation | 'close',
    send: (answered: (exchange: Promise<void>) => void) => Promise<T>, cleanup = false, decided?: Promise<unknown>): Promise<T> {
    authorize(reservation, cleanup);
    const exchanges: Promise<void>[] = [];
    const answer = send((exchange) => { exchanges.push(exchange); });
    const exchange = Promise.allSettled([answer, ...exchanges]).then(() => undefined);
    const receipt = decided ? Promise.race([exchange, decided.then(() => undefined, () => exchange)]) : exchange;
    receipts.add(receipt);
    void receipt.then(() => receipts.delete(receipt));
    return answer;
  }

  /**
   * `client` with every request that may change OpenCode's state dispatched through the owner; reads pass. Close's writes
   * are the session's cleanup writes, or what their job owns them through (its put-back's late reports).
   */
  function gated(reservation: OpenCodeReservation | 'close', client: OpenCodeHttpClient, cleanup = false): OpenCodeHttpClient {
    return Object.freeze({ ...client,
      request: <T>(request: OpenCodeRequest) => (WRITES.has(request.method)
        ? dispatch(reservation, (answered) => client.request<T>({ ...request,
          ...(reservation === 'close' ? { owner: request.owner ?? input.runtime.cleanupWrites } : {}),
          answered: (exchange) => { answered(exchange); request.answered?.(exchange); } }), cleanup, request.decided)
        : client.request<T>(request)) });
  }

  /**
   * The session's server, started for `reservation` if none runs; refused once admission closed. Close revokes or stops
   * every reservation, so none starts a server for it.
   */
  async function acquire(reservation: OpenCodeReservation): Promise<OpenCodeMaterialization> {
    const after = [...reservations].find((entry) => entry === reservation)?.after;
    if (after) await openCodeCallerWait(after, reservation.signal);
    const materialization = await input.runtime.ensureStarted({ nativeSessionId: input.nativeSessionId, signal: reservation.signal });
    if (phase !== 'open') throw closed();
    reservation.signal.throwIfAborted();
    return materialization;
  }

  return Object.freeze({
    reserve, authorize, dispatch, gated, acquire,
    isOpen: () => phase === 'open',
    /** `error` told as the session's stop once close began, if the stop caused it, its own failure its cause; else as it is. */
    stopping: (error: unknown): unknown => (phase === 'open' || !openCodeStopCaused(error) ? error
      : error instanceof OpenCodeProviderSessionError && error.reasonCode === OPENCODE_SESSION_STOPPED ? error
        : new OpenCodeProviderSessionError(OPENCODE_SESSION_STOPPED, { cause: error })),
    attempt: () => closer.pending(),
    /** Close's work still running, past its attempt's deadline too: settles as that work ends, however late. */
    work: (): Promise<void> | undefined => closer.work(),
    /** The current close attempt's deadline, from its call: close's steps read it only to decide what they still start. */
    deadline: () => closer.deadline(),
    closing: closing.signal,
    exclusive: () => exclusive,
    /** Every dispatched request's answer: a write's answer or its server's exit, a read's at its timeout too. */
    async settleReceipts(): Promise<void> {
      while (receipts.size > 0) await Promise.all([...receipts]);
    },
    /**
     * Close, on the one cleanup owner (`cleanupOwner.ts`): a close asked while an attempt is pending joins it; admission
     * ends, every unsent reservation is revoked and `closing` aborts once the attempt is published (a listener asking close
     * again joins this attempt), and `body` starts close's work. The attempt settles at the earlier of the work's end and
     * the deadline, the work observed either way and going on past it. A failed attempt leaves admission closed, and a
     * retry has a budget of its own, joining work still running.
     */
    close(work: () => OpenCodeCloseWork, reason: unknown, source: 'application' | 'disposal' = 'application',
      signal?: AbortSignal): Promise<void> {
      // An already-aborted reentrant close can observe the cleanup another caller has started.
      if (signal?.aborted) {
        const pending = closer.pending();
        if (pending) return pending;
        if (input.runtime.cleanupWrites.waitState() !== 'waiting') signal.throwIfAborted();
        source = 'disposal';
      }
      body ??= work;
      const attempt = closer.attempt(reason);
      if (source === 'disposal' || closer.finished()) return attempt;
      const deadline = closer.deadline()!;
      const outcome = outcomes.get(attempt) ?? { told: false };
      outcomes.set(attempt, outcome);
      if (signal) return openCodeCallerWait(attempt, signal, undefined, input.runtime.observeCleanup(AbortSignal.any([deadline, signal]), outcome));
      if (observedAttempt !== attempt) {
        observedAttempt = attempt;
        const leave = input.runtime.observeCleanup(deadline, outcome);
        void attempt.then(leave, leave);
      }
      return attempt;
    },
    /** Close's stop of work it could not revoke, dispatched or not: the work ends through its own teardown. */
    stop(reservation: OpenCodeReservation | undefined, reason: unknown) { [...reservations].find((entry) => entry === reservation)?.abort(reason); },
  });
}

export type OpenCodeSessionOwner = ReturnType<typeof createOpenCodeSessionOwner>;
