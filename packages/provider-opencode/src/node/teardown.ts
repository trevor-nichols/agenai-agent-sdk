// ------------------------------------------------------------------------------------------------
//                teardown.ts - Native settlement and control dispatch for an OpenCode connection (D46, D47)
// ------------------------------------------------------------------------------------------------

import { createOpenCodeControlDispatch, type OpenCodeWriteOwner } from './joinedCalls.js';
import type { OpenCodeEventRouter } from './eventRouter.js';
import { nativeId, nativeRecord } from './events/types.js';
import type { OpenCodeExecutionEnd, OpenCodeInboxOwner, OpenCodeIngressLedger } from './ingressLedger.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from './transport/client.js';
import type { OpenCodeWriteSettlement } from './transport/unawaited.js';

/** OpenCode has not confirmed that it settled what the session started; the close can be retried. */
export class OpenCodeTeardownError extends Error {
  constructor(readonly reasonCode: string, options?: ErrorOptions) {
    super('OpenCode did not confirm the session was settled.', options);
    this.name = 'OpenCodeTeardownError';
  }
}

const OPENCODE_INTERRUPT_SETTLEMENT_MS = 5_000;
const POLL_MS = 100;
const PRESSURED_READ_TIMEOUT_MS = 1_000;

export function openCodeControlIngressSignal(pressure: AbortSignal, signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([pressure, signal]) : pressure;
}

type Client = Pick<OpenCodeHttpClient, 'request'>;
type ExecutionEvidence = OpenCodeExecutionEnd | 'inactive' | 'server_stopped';
type InterruptResult =
  | Readonly<{ kind: 'settled'; evidence: ExecutionEvidence; attributed: boolean }>
  | Readonly<{ kind: 'unconfirmed'; error?: unknown }>;

/**
 * `admit`, an application's stop: checked as the interrupt is sent, so one its session's close overtook is never sent.
 * `cleanup`: close's or disposal's teardown, joining the interrupt as its own from this call on (10:55).
 */
export type OpenCodeInterruptTarget = Readonly<{ sessionId: string; epoch: number; listed?: boolean; waitMs?: number;
  application?: boolean; signal?: AbortSignal; admit?: () => void; owner?: OpenCodeWriteOwner; cleanup?: boolean }>;

export type OpenCodeExecutionSettled = (sessionId: string, evidence: ExecutionEvidence) => void;

export interface OpenCodeInboxObligations {
  /** Holds an accepted entry in its owning session's inbox until OpenCode delivers it or answers its cancel. */
  readonly accepted: (inboxId: string, owner?: Partial<OpenCodeInboxOwner>) => void;
  /** Keeps the identity of each entered control admission available to teardown. */
  readonly submit: (write: (accept: (inboxId: string) => void) => Promise<string | undefined>, owner: OpenCodeInboxOwner) => Promise<string | undefined>;
  /** Cancels an undelivered entry in its owning session, unless `signal` aborted before it is sent. A failed cancel leaves it owned. */
  readonly cancel: (inboxId: string, owner: OpenCodeWriteOwner, signal?: AbortSignal) => Promise<void>;
  readonly backpressure: () => AbortSignal;
}

export interface OpenCodeTeardown extends OpenCodeInboxObligations {
  readonly interrupt: (target: OpenCodeInterruptTarget) => Promise<InterruptResult>;
  readonly activeSessions: (timeoutMs?: number, signal?: AbortSignal) => Promise<ReadonlySet<string> | undefined>;
  /** A cleanup attempt withdraws all pending entries, including identities learned before its wait ends. */
  readonly beginWithdrawals: (owner: OpenCodeWriteOwner, signal?: AbortSignal) => () => void;
  /**
   * On an attached server, releases the connection only once OpenCode has settled its owned work. `signal` (a close's
   * deadline) only decides whether a withdrawal or an interrupt is still sent: past it, a spawned server is stopped
   * anyway, and an attached one reports what it could not confirm. Nothing here bounds a wait: close's own deadline
   * bounds close, and OpenCode's shutdown keeps its grace.
   */
  readonly settle: (signal: AbortSignal | undefined, owner: OpenCodeWriteOwner) => Promise<void>;
}

/** The current execution, or the next one when its start has not arrived. */
export function openCodeCurrentEpoch({ epoch, running, last }: ReturnType<OpenCodeIngressLedger['execution']>): number {
  return running || last !== undefined ? epoch : epoch + 1;
}

/** A status that confirms OpenCode refused a control before applying it. */
export function openCodeControlRefused(error: unknown): boolean {
  const status = error instanceof OpenCodeTransportError ? error.diagnostics.status : undefined;
  return status !== undefined && status >= 400 && status < 500 && status !== 408;
}

export function createOpenCodeTeardown(input: {
  readonly client: Client;
  readonly nativeSessionId: string;
  readonly owned: boolean;
  readonly router: Pick<OpenCodeEventRouter, 'ingress' | 'backpressure' | 'treeSessions' | 'restore' | 'descendant'>;
  readonly lookup: (sessionId: string) => Promise<ReturnType<OpenCodeEventRouter['descendant']>>;
  readonly onExecutionSettled: OpenCodeExecutionSettled;
  readonly cleanupWrites?: OpenCodeWriteOwner;
  readonly reconcile: (strict: boolean, owner: OpenCodeWriteOwner) => Promise<void>;
  readonly warn?: (reasonCode: string) => void;
  readonly release: () => Promise<void>;
  /** Aborted once the connection was stopped (the instance's disposal): nothing more can be confirmed through it. */
  readonly stopped?: AbortSignal;
}): OpenCodeTeardown {
  const { client, router, nativeSessionId: root } = input;
  const { ingress, backpressure } = router;
  const { lookup } = input;
  let listsActive = true;
  let released = false;
  let closing = false;
  const joinClose = createOpenCodeControlDispatch<void>();
  const joinInterrupt = createOpenCodeControlDispatch<InterruptResult>();
  const acknowledgedInterrupts = new Map<string, number>();
  const admissions = new Set<Promise<unknown>>();
  type WithdrawalPass = { withdraw: (inboxId: string) => void; retryRefused: () => void };
  const withdrawalPasses = new Set<WithdrawalPass>();
  const pendingCancels = new Map<string, Set<Promise<OpenCodeWriteSettlement>>>();
  const withdrawalWaits = new Map<Promise<void>, string>();
  const withdrawalFailures = new Map<string, unknown>();
  let withdrawalChanged = Promise.withResolvers<void>();
  const notifyWithdrawal = () => {
    withdrawalChanged.resolve();
    withdrawalChanged = Promise.withResolvers<void>();
  };
  const acceptEntry = (inboxId: string, owner: OpenCodeInboxOwner) => {
    ingress.accept(inboxId, owner);
    for (const pass of withdrawalPasses) pass.withdraw(inboxId);
  };

  /** Apply each native answer to the session id it names, including unknown active-status variants. */
  async function activeSessions(timeoutMs?: number, signal?: AbortSignal): Promise<ReadonlySet<string> | undefined> {
    if (!listsActive) return undefined;
    try {
      const active = nativeRecord(nativeRecord(await client.request({ operation: 'session.active', method: 'GET', path: '/api/session/active',
        ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(signal ? { signal } : {}) }))?.data);
      if (active === undefined) return undefined;
      return new Set(Object.keys(active).filter((key) => nativeId(key) !== undefined));
    } catch (error) {
      if (error instanceof OpenCodeTransportError && error.category === 'not_found') listsActive = false;
      return undefined;
    }
  }

  /** Follows OpenCode's own ancestry for active sessions that backpressure kept out of the ingress ledger. */
  async function runningTree(active: ReadonlySet<string> | undefined): Promise<readonly string[]> {
    const tree = new Set([root, ...router.treeSessions()]);
    if (!active) return [...tree].filter((id) => ingress.execution(id).running);
    const fetched = new Map<string, ReturnType<typeof lookup>>();
    const parent = (id: string) => {
      const known = router.descendant(id);
      if (known) return Promise.resolve(known);
      const held = fetched.get(id) ?? lookup(id);
      fetched.set(id, held);
      return held;
    };
    for (const id of active) {
      const chain = new Map<string, NonNullable<Awaited<ReturnType<typeof lookup>>>>();
      let current = id;
      while (!tree.has(current) && !chain.has(current)) {
        const found = await parent(current);
        if (!found) break;
        chain.set(current, found);
        current = found.parentId;
      }
      if (!tree.has(current)) continue;
      for (const [sessionId, found] of [...chain].reverse()) {
        tree.add(sessionId);
        router.restore(sessionId, found);
      }
    }
    return [...tree].filter((id) => active.has(id));
  }

  function pendingEntry(inboxId: string) {
    const entry = ingress.entry(inboxId);
    return entry?.state.kind === 'pending' && !entry.released ? entry : undefined;
  }

  async function cancel(inboxId: string, owner: OpenCodeWriteOwner, signal?: AbortSignal): Promise<void> {
    const entry = pendingEntry(inboxId);
    if (!entry) return;
    await client.request({ operation: 'session.inbox.cancel', method: 'DELETE',
      path: `/api/session/${encodeURIComponent(entry.sessionId)}/inbox/${encodeURIComponent(inboxId)}`,
      owner, ...(signal ? { signal } : {}),
      exchanged(settlement) {
        const writes = pendingCancels.get(inboxId) ?? new Set();
        pendingCancels.set(inboxId, writes);
        writes.add(settlement);
        void settlement.then((answer) => {
          if (!writes.delete(settlement)) return;
          if (typeof answer === 'object' && answer.status >= 200 && answer.status < 300) {
            ingress.released(inboxId);
            withdrawalFailures.delete(inboxId);
            // The entry is settled. The transport still owes each other write its own answer.
            for (const _write of writes) input.warn?.('opencode_inbox_cancel_superseded');
            writes.clear();
          }
          if (!writes.size && pendingCancels.get(inboxId) === writes) pendingCancels.delete(inboxId);
        });
      } });
  }

  function beginWithdrawals(owner: OpenCodeWriteOwner, signal?: AbortSignal): () => void {
    const attempted = new Map<string, 'entered' | 'refused'>();
    const withdraw = (inboxId: string) => {
      if (signal?.aborted || attempted.has(inboxId) || !pendingEntry(inboxId)) return;
      attempted.set(inboxId, 'entered');
      // Register all attempts before any can dispatch into the transport.
      const work = Promise.resolve().then(() => cancel(inboxId, owner, signal)).catch((error: unknown) => {
        if (pendingEntry(inboxId)) {
          withdrawalFailures.set(inboxId, error);
          if (error instanceof OpenCodeTransportError && error.diagnostics.status !== undefined) attempted.set(inboxId, 'refused');
        }
      }).finally(() => {
        withdrawalWaits.delete(work);
        notifyWithdrawal();
      });
      withdrawalWaits.set(work, inboxId);
    };
    const pass: WithdrawalPass = {
      withdraw,
      retryRefused() {
        for (const [inboxId, state] of attempted) {
          if (state !== 'refused') continue;
          attempted.delete(inboxId);
          withdraw(inboxId);
        }
      },
    };
    withdrawalPasses.add(pass);
    for (const entry of ingress.pending()) withdraw(entry.inboxId);
    return () => { withdrawalPasses.delete(pass); };
  }

  async function drainWithdrawals(): Promise<void> {
    const unwatch = ingress.onInboxSettlement(notifyWithdrawal);
    try {
      while ([...withdrawalWaits.values()].some(pendingEntry)) await withdrawalChanged.promise;
    } finally {
      unwatch();
    }
  }

  const executionEnd = (sessionId: string, epoch: number): OpenCodeExecutionEnd | undefined => {
    const { last } = ingress.execution(sessionId);
    return last?.epoch === epoch ? last.end : undefined;
  };

  /** An acknowledgment can identify the interruption. Only terminal ingress or native inactivity confirms settlement. */
  function interrupt({ sessionId, epoch, listed, waitMs = OPENCODE_INTERRUPT_SETTLEMENT_MS, application, signal, admit, owner, cleanup }: OpenCodeInterruptTarget): Promise<InterruptResult> {
    return joinInterrupt(JSON.stringify([sessionId, epoch]), async (callers) => {
      // Close's and disposal's observations watch this write; their teardown makes it their own only as it joins it.
      if (input.cleanupWrites) callers.include(input.cleanupWrites);
      admit?.();
      let acknowledged = false;
      // An attached session can be interrupted by another client. Its event confirms execution state only.
      let attribution: ReturnType<typeof ingress.interrupted> | undefined;
      const settled = (end: ExecutionEvidence): InterruptResult => {
        const attributed = end === 'interrupted' && (acknowledged || attribution?.observed() === true);
        if (acknowledgedInterrupts.get(sessionId) === epoch) acknowledgedInterrupts.delete(sessionId);
        return { kind: 'settled', evidence: end, attributed };
      };
      const alreadyEnded = executionEnd(sessionId, epoch);
      if (alreadyEnded) return settled(alreadyEnded);
      const state = ingress.execution(sessionId);
      if (state.epoch > epoch) return { kind: 'unconfirmed' };
      const terminal = ingress.executionEnded(sessionId, epoch);
      const deadline = Date.now() + waitMs;
      let knownRunning = listed || state.running;
      let error: unknown;
      try {
        try {
          // An acknowledged interrupt whose evidence is only behind a full queue is not sent again; one that did not settle is.
          if (acknowledgedInterrupts.get(sessionId) !== epoch || !backpressure().aborted) {
            const evidence = attribution = input.owned && sessionId === root ? ingress.interrupted(sessionId, epoch) : undefined;
            let sent = false;
            const reply = client.request({ operation: 'session.interrupt', method: 'POST',
              path: `/api/session/${encodeURIComponent(sessionId)}/interrupt`, owner: callers,
              dispatched: () => { sent = true; }, ...(evidence ? { decided: evidence.seen } : {}) }).then((answer) => {
                const interrupted = nativeRecord(answer)?.interrupted;
                const current = ingress.execution(sessionId);
                acknowledged = interrupted === true && current.epoch <= epoch && current.last?.epoch !== epoch;
                if (acknowledged) acknowledgedInterrupts.set(sessionId, epoch);
                if (interrupted === false) evidence?.cancel();
              }, (failure: unknown) => {
                if (!sent || openCodeControlRefused(failure)) evidence?.cancel();
                throw failure;
              });
            // Terminal ingress releases the callers. Only attributable evidence settles the write in the transport.
            let timer: NodeJS.Timeout | undefined;
            const timedOut = new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new DOMException('OpenCode did not confirm the interruption in time.', 'TimeoutError')),
                Math.max(0, deadline - Date.now()));
              timer.unref();
            });
            try {
              const nativeEnd = await Promise.race([reply, terminal.seen, timedOut]);
              if (nativeEnd) return settled(nativeEnd);
            } finally {
              clearTimeout(timer);
            }
          }
        } catch (failure) {
          error = failure;
        }
        for (;;) {
          const end = executionEnd(sessionId, epoch);
          if (end) return settled(end);
          const remaining = deadline - Date.now();
          if (remaining <= 0) return { kind: 'unconfirmed', error };
          const pressure = backpressure();
          if (pressure.aborted && listed === undefined) return { kind: 'unconfirmed', error };
          const reading = listed === undefined
            ? activeSessions(remaining, pressure)
            : activeSessions(pressure.aborted ? Math.min(remaining, PRESSURED_READ_TIMEOUT_MS) : remaining);
          const active = await Promise.race([reading, terminal.seen]);
          if (typeof active === 'string') return settled(active);
          const nativeEnd = executionEnd(sessionId, epoch);
          if (nativeEnd) return settled(nativeEnd);
          const interrupted = acknowledgedInterrupts.get(sessionId) === epoch;
          if (active && !active.has(sessionId) && (knownRunning || interrupted)) {
            return settled(interrupted ? 'interrupted' : 'inactive');
          }
          knownRunning ||= active?.has(sessionId) === true;
          if (error || pressure.aborted || (!listsActive && ingress.isBlind())) return { kind: 'unconfirmed', error };
          if (!pressure.aborted) await ingress.changed(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), pressure);
        }
      } finally {
        terminal.cancel();
      }
    }, application ? { ...(signal ? { signal } : {}), onAbort: () => ({ kind: 'unconfirmed' }) } : undefined, owner, cleanup);
  }

  /** Reads go on whatever the deadline; `signal` only decides whether an interrupt is still sent. */
  async function settleExecutions(owner: OpenCodeWriteOwner, signal?: AbortSignal): Promise<void> {
    const atStart = new Map(router.treeSessions().map((id) => [id, ingress.execution(id)]));
    let active = await activeSessions();
    if (active === undefined && listsActive) active = await activeSessions();
    const running = await runningTree(active);
    const unsettled = await Promise.all(running.map(async (sessionId) => {
      const state = ingress.execution(sessionId);
      const previous = atStart.get(sessionId);
      const endedSinceStart = previous?.running || (state.last !== undefined && state.epoch > (previous?.epoch ?? 0));
      const result = await interrupt({ sessionId, epoch: state.running || endedSinceStart ? state.epoch : state.epoch + 1,
        listed: active !== undefined, owner, cleanup: true, ...(signal ? { admit: () => signal.throwIfAborted() } : {}) });
      if (result.kind === 'unconfirmed') return result;
      input.onExecutionSettled(sessionId, result.evidence);
      return undefined;
    }));
    if (unsettled.some((result) => result !== undefined) || (active === undefined && listsActive)) {
      const error = unsettled.find((result) => result?.error !== undefined)?.error;
      throw new OpenCodeTeardownError('opencode_interrupt_unconfirmed', error === undefined ? undefined : { cause: error });
    }
    for (const sessionId of router.treeSessions()) {
      const state = ingress.execution(sessionId);
      if (!state.running && state.last) input.onExecutionSettled(sessionId, state.last.end);
      if (active && !active.has(sessionId) && acknowledgedInterrupts.has(sessionId)) {
        acknowledgedInterrupts.delete(sessionId);
        input.onExecutionSettled(sessionId, 'interrupted');
      }
    }
  }

  /** This teardown's own release failed (OpenCode not stopped), owing these sessions' ends: only the release is tried again. */
  let unreleased: readonly string[] | undefined;
  async function attempt(owner: OpenCodeWriteOwner, signal?: AbortSignal): Promise<void> {
    // A connection already stopped was released by the one who stopped it; what it could not confirm was reported then.
    if (input.stopped?.aborted && !unreleased) {
      released = true;
      return;
    }
    const spawnedSessions = unreleased ?? await settleOwned(owner, signal);
    unreleased = spawnedSessions;
    await input.release();
    unreleased = undefined;
    for (const sessionId of spawnedSessions) {
      const state = ingress.execution(sessionId);
      const evidence = state.running ? 'server_stopped' : state.last?.end;
      if (evidence) input.onExecutionSettled(sessionId, evidence);
    }
    released = true;
  }

  let retryRefused = false;
  async function settleOwned(owner: OpenCodeWriteOwner, signal?: AbortSignal): Promise<readonly string[]> {
    const problems: unknown[] = [];
    const step = async (work: Promise<void>) => { try { await work; } catch (error) { problems.push(error); } };
    // Connection recovery can run without a public close or disposal.
    const finishWithdrawals = withdrawalPasses.size === 0 ? beginWithdrawals(owner, signal) : undefined;
    if (retryRefused) {
      retryRefused = false;
      // A retry of the shared work can repeat a native refusal using each live pass's own budget.
      for (const pass of withdrawalPasses) pass.retryRefused();
    }
    try {
      // Admissions retain their late identities independently. A cleanup retry can issue DELETEs while this wait holds.
      await Promise.allSettled(admissions);
      await drainWithdrawals();
      const spawnedSessions = input.owned ? router.treeSessions() : [];
      if (!input.owned) await step(settleExecutions(owner, signal));
      await step(input.reconcile(!input.owned, owner));
      await drainWithdrawals();
      if (!input.owned) {
        const [entry] = ingress.pending();
        if (entry || admissions.size > 0) {
          retryRefused = entry !== undefined;
          const failure = entry && withdrawalFailures.get(entry.inboxId);
          throw new OpenCodeTeardownError('opencode_inbox_cleanup_unconfirmed', { cause: failure ?? problems[0] });
        }
        if (problems.length > 0) {
          throw problems[0] instanceof OpenCodeTeardownError ? problems[0] : new OpenCodeTeardownError('opencode_request_settlement_unconfirmed', { cause: problems[0] });
        }
      }
      return spawnedSessions;
    } finally {
      finishWithdrawals?.();
    }
  }

  return Object.freeze<OpenCodeTeardown>({
    accepted(inboxId, owner) {
      acceptEntry(inboxId, { sessionId: owner?.sessionId ?? root, purpose: owner?.purpose ?? 'prompt' });
    },
    submit(write, owner) {
      if (closing) return Promise.reject(new OpenCodeTeardownError('opencode_session_closed'));
      const accepted = new Set<string>();
      const accept = (inboxId: string) => {
        if (accepted.has(inboxId)) return;
        accepted.add(inboxId);
        acceptEntry(inboxId, owner);
      };
      const admission = Promise.resolve().then(() => write(accept)).then((inboxId) => {
        if (inboxId) accept(inboxId);
        return inboxId;
      }).finally(() => { admissions.delete(admission); });
      admissions.add(admission);
      return admission;
    },
    cancel,
    backpressure,
    activeSessions,
    interrupt,
    beginWithdrawals,
    settle(signal, owner) {
      closing = true;
      return released ? Promise.resolve() : joinClose(root, (callers) => {
        if (input.cleanupWrites) callers.joinedBy(input.cleanupWrites);
        return attempt(callers, signal);
      }, undefined, owner);
    },
  });
}
