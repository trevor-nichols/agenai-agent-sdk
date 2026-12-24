import { isAgentRuntimeSessionCloseReason } from '@agen-ai/agent-runtime';

import { OpenCodeWait, watchOpenCodeWaits, type OpenCodeCallerLeave, type OpenCodeCallerWait, type OpenCodeOutcome,
  type OpenCodeWaitEnding, type OpenCodeWriteOwner, type OpenCodeWriteWait } from './callerWait.js';

export type { OpenCodeCallerLeave, OpenCodeCallerWait, OpenCodeOutcome, OpenCodeWriteOwner } from './callerWait.js';

/**
 * The caller's signal bounds its wait. The work remains observed and keeps its own lifecycle. A plain `leave` ends the
 * wait as a receipt either way: a cleanup's deadline is its caller's receipt.
 */
export function openCodeCallerWait<T>(work: Promise<T>, signal?: AbortSignal,
  onAbort?: () => T | PromiseLike<T>, leave?: OpenCodeCallerLeave | (() => void)): Promise<T> {
  if (!signal) return leave ? work.finally(leave) : work;
  const depart = leave && 'depart' in leave ? leave.depart : leave;
  const stopped = Promise.withResolvers<T>();
  const abort = () => {
    depart?.(signal.reason);
    if (!onAbort) return stopped.reject(signal.reason);
    try { stopped.resolve(onAbort()); } catch (error) { stopped.reject(error); }
  };
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  return Promise.race([stopped.promise, work]).finally(() => {
    signal.removeEventListener('abort', abort);
    leave?.();
  });
}

/**
 * A live reader keeps ownership between pulls. Abort relinquishes it before any background cleanup completes. Each value
 * handed to the reader is a receipt for what settled before it; a reader that withdraws has departed, and a value the
 * source yields after that reaches `onUnread`.
 */
export function openCodeCallerStream<T>(source: AsyncGenerator<T, void, unknown>, signal: AbortSignal | undefined,
  leave: OpenCodeCallerLeave | (() => void),
  options: { onLeave?: () => void; onWithdraw?: () => void; onUnread?: (value: T) => void } = {}): AsyncIterableIterator<T> {
  const withdrawal = new AbortController();
  const done = Object.freeze({ done: true, value: undefined } as const);
  let ended = false;
  const finish = (departed: boolean) => {
    if (ended) return false;
    ended = true;
    signal?.removeEventListener('abort', abandon);
    if (departed && 'depart' in leave) leave.depart(signal?.aborted ? signal.reason : undefined);
    else leave();
    options.onLeave?.();
    return true;
  };
  const withdraw = () => {
    if (!finish(true)) return false;
    withdrawal.abort();
    options.onWithdraw?.();
    return true;
  };
  const abandon = () => {
    if (withdraw()) void source.return().catch(() => undefined);
  };
  if (signal?.aborted) abandon();
  else signal?.addEventListener('abort', abandon, { once: true });
  return {
    next() {
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (ended) return Promise.resolve(done);
      const work = source.next().then((step) => {
        if (step.done) finish(false);
        else if (withdrawal.signal.aborted) options.onUnread?.(step.value);
        else if ('receive' in leave) leave.receive();
        return step;
      }, (error: unknown) => { finish(false); throw error; });
      return openCodeCallerWait<IteratorResult<T>>(work, withdrawal.signal, () => {
        signal?.throwIfAborted();
        return done;
      });
    },
    return() {
      abandon();
      return Promise.resolve(done);
    },
    throw(error: unknown) {
      abandon();
      return Promise.reject(error);
    },
    [Symbol.asyncIterator]() { return this; },
  };
}

export const openCodeBackgroundWrites: OpenCodeWriteOwner = Object.freeze({
  waitState: () => 'background' as const,
  waits: () => [],
  onJoin: () => () => undefined,
  observe: () => undefined,
});

/** Application waits for a shared write, and the observations of a close or disposal that may own it. */
export class OpenCodeWriteCallers implements OpenCodeWriteOwner {
  private readonly pending = new Set<OpenCodeWait>();
  private readonly joiners = new Set<() => void>();
  /** Any wait, an observation included: a settlement arriving once none waits is reported. */
  private hadCaller = false;
  private hadObservation = false;
  /**
   * Whether an application caller waited on this owner itself, and how many left on their own: before a close or disposal
   * joined the write, or after; or were handed to close by the runtime's stop.
   */
  private callers = false;
  private handsOver = false;
  private departures = 0;
  private joinedDepartures = 0;
  private handovers = 0;
  private received = false;
  /**
   * The outcome owed to this owner's observations, once all of them left: a close's whose caller left, whether it left
   * before or after the others ended (a disposal's deadline included).
   */
  private departedOutcome: OpenCodeOutcome | undefined;
  private leftOutcome: OpenCodeOutcome | undefined;
  private readonly participants = new Set<OpenCodeWriteOwner>();
  private readonly cleanupJoins = new Set<OpenCodeWriteOwner>();

  /** `audience`: a login's reader, owed the attempt's outcome once, whatever this cancel's own callers receive (09:46). */
  constructor(private readonly audience?: Readonly<{ reader: OpenCodeWriteOwner; outcome: OpenCodeOutcome }>) {}

  /** A caller of another operation can also be waiting on this joined control. */
  include(owner: OpenCodeWriteOwner): void {
    if (owner !== this) this.participants.add(owner);
  }

  /**
   * Close's and disposal's cleanup joins this write itself (a teardown interrupt): a caller that leaves while one of their
   * observations waits leaves it close's own.
   */
  joinedBy(owner: OpenCodeWriteOwner): void {
    this.include(owner);
    this.cleanupJoins.add(owner);
  }

  /** A disposal observer can wait for cleanup but cannot authorize a new native write. */
  hasWaitingCaller(): boolean {
    return this.pending.size > 0;
  }

  waitState(): OpenCodeWriteWait {
    if (this.hasWaitingCaller()) return 'waiting';
    let hadCaller = this.hadCaller;
    for (const owner of this.participants) {
      const state = owner.waitState();
      if (state === 'waiting') return 'waiting';
      hadCaller ||= state === 'departed';
    }
    return hadCaller ? 'departed' : 'background';
  }

  waits(): readonly OpenCodeCallerWait[] {
    return [...this.pending, ...this.participantWaits()];
  }

  closeOutcome(): OpenCodeOutcome | undefined {
    return this.departedOutcome ?? [...this.participants].map((owner) => owner.closeOutcome?.()).find((outcome) => outcome);
  }

  observed(): boolean {
    return this.hadObservation || [...this.participants].some((owner) => owner.observed?.());
  }

  onJoin(listener: () => void): () => void {
    let removals: (() => void)[] = [];
    let called = false;
    const remove = () => { for (const removal of removals) removal(); };
    const once = () => {
      if (called) return;
      called = true;
      remove();
      listener();
    };
    this.joiners.add(once);
    removals = [() => this.joiners.delete(once), ...[...this.participants].map((owner) => owner.onJoin(once))];
    return remove;
  }

  readonly observe = (settled: Promise<unknown>, report: () => void): void => {
    void settled.then(() => this.owe(report));
  };

  /**
   * A settlement belongs to the waits pending as it arrives: a receipt handed to any of them carries it, and if all of
   * them leave first it passes to waits that joined since, or is reported once. An operation's
   * writes are its application callers': one that left on its own is owed its report, which no close's or disposal's
   * observation takes. Those observations decide close's own writes, the cleanup a departure started
   * (an owner with no callers of its own, including the operation's) once they join it, and a write close took from a
   * caller still waiting, which the runtime's stop to close the session hands to close's callers.
   */
  private owe(report: () => void): void {
    if (this.received) return;
    if (this.audience) this.oweReader(report);
    else if (this.callers) this.oweCallers(report);
    else this.oweWaits(report, () => this.waits(), true);
  }

  /**
   * The application callers decide. Once none is left: one that left on its own before close's cleanup joined the write
   * is reported, a close merely watching never taking it (10:55); one that left after leaves it close's own; else the
   * participants decide, close's callers once the runtime's stop handed it to them.
   */
  private oweCallers(report: () => void): void {
    const present = [...this.pending, ...this.participantWaits().filter((wait) => !wait.cleanup)];
    if (present.length > 0) this.watch(present, () => this.oweCallers(report));
    else if (this.departures > 0) report();
    else this.oweWaits(report, () => this.participantWaits(), this.joinedDepartures > 0, this.handovers > 0);
  }

  /**
   * These waits decide; with none, it is reported if one had left. Handed to close, it waits for close's callers to join,
   * and is reported if they had already come and gone. `own`: close's own writes, which one report of close's outcome
   * carries for close's callers who left (09:37).
   */
  private oweWaits(report: () => void, scope: () => readonly OpenCodeCallerWait[], own: boolean, handed = false): void {
    const present = scope();
    if (present.length > 0) this.watch(present, (waits) => this.oweWaits(report, scope, own, waits.some((wait) => wait.handed())));
    else if (handed && !this.observed()) this.onJoin(() => this.oweWaits(report, scope, own));
    else if (handed || this.waitState() === 'departed') {
      const outcome = own ? this.closeOutcome() : undefined;
      if (outcome?.told) return;
      if (outcome) outcome.told = true;
      report();
    }
  }

  /** A login's cancel: its reader receives the attempt's outcome, or it is reported once no reader is left (09:46). */
  private oweReader(report: () => void): void {
    const { reader, outcome } = this.audience!;
    const present = reader.waits().filter((wait) => !wait.cleanup);
    if (present.length > 0) this.watch(present, () => this.oweReader(report));
    else if (!outcome.told) {
      outcome.told = true;
      report();
    } else if (this.callers) this.oweCallers(report);
  }

  private participantWaits = (): OpenCodeCallerWait[] => [...this.participants].flatMap((owner) => owner.waits());
  private watch = (present: readonly OpenCodeCallerWait[], ended: (waits: readonly OpenCodeCallerWait[]) => void): void =>
    watchOpenCodeWaits(present, () => this.received, ended);

  /**
   * A turn's or an operation's callers, whose signals the runtime builds and aborts with the session's close reason as
   * it closes the session: such a departure hands what the wait was owed to close's callers. Any other wait's abort is
   * its caller's own, whatever its reason, another session's close reason included.
   */
  stoppable(): void {
    this.handsOver = true;
  }

  /** Register a public wait before starting work; its signal's abort is its caller's departure. */
  wait(signal?: AbortSignal): OpenCodeCallerLeave {
    this.callers = true;
    return this.register(new OpenCodeWait(false), signal);
  }

  /** A close's or disposal's observation: it carries close's own writes and those handed to it, never a departed caller's. */
  observation(outcome: OpenCodeOutcome = { told: false }): OpenCodeCallerLeave {
    this.hadObservation = true;
    return this.register(new OpenCodeWait(true, outcome));
  }

  private register(wait: OpenCodeWait, signal?: AbortSignal): OpenCodeCallerLeave {
    this.hadCaller = true;
    this.pending.add(wait);
    const end = (ending: OpenCodeWaitEnding) => {
      if (!wait.end(ending)) return;
      this.pending.delete(wait);
      signal?.removeEventListener('abort', aborted);
      if (!wait.cleanup) {
        const joined = [...this.cleanupJoins].some((owner) => owner.waits().some((other) => other.cleanup));
        if (ending === 'departed') this[joined ? 'joinedDepartures' : 'departures'] += 1;
        if (ending === 'handed') this.handovers += 1;
      } else {
        if (ending === 'departed') this.leftOutcome = wait.outcome;
        if (![...this.pending].some((other) => other.cleanup)) {
          this.departedOutcome = this.leftOutcome;
          this.leftOutcome = undefined;
        }
      }
      wait.notify();
    };
    const depart = (reason?: unknown) => end(!wait.cleanup && this.handsOver && isAgentRuntimeSessionCloseReason(reason) ? 'handed' : 'departed');
    const aborted = () => depart(signal?.reason);
    if (signal?.aborted) aborted();
    else signal?.addEventListener('abort', aborted, { once: true });
    for (const joiner of [...this.joiners]) joiner();
    return Object.assign(() => end('received'), { depart, receive: () => wait.receive() });
  }

  join<T>(work: Promise<T>, onAbort?: () => T, signal?: AbortSignal, confirms?: (result: T) => boolean): Promise<T> {
    if (!confirms) return openCodeCallerWait(work, signal, onAbort, this.wait());
    const leave = this.wait(signal);
    const settled = work.then((value) => ({ kind: 'settled' as const, value }));
    const departed = onAbort && (() => ({ kind: 'departed' as const, value: onAbort() }));
    return openCodeCallerWait<{ kind: 'settled' | 'departed'; value: T }>(settled, signal, departed).then(({ kind, value }) => {
      // A definitive operation receipt can reach the caller while its server is still draining.
      if (kind === 'settled' && confirms(value)) this.received = true;
      return value;
    }).finally(leave);
  }
}

/**
 * One dispatch per target, published before execution so reentrant callers join it. `cleanup`: `owner` is close's or
 * disposal's teardown, which joins the write as its own cleanup at this call, whoever started it (10:55).
 */
export function createOpenCodeControlDispatch<Result>() {
  const running = new Map<string, { work: Promise<Result>; callers: OpenCodeWriteCallers }>();
  return (target: string, execute: (callers: OpenCodeWriteCallers) => Promise<Result>,
    caller?: { signal?: AbortSignal; onAbort: () => Result }, owner?: OpenCodeWriteOwner, cleanup = false): Promise<Result> => {
    caller?.signal?.throwIfAborted();
    let active = running.get(target);
    if (!active) {
      const callers = new OpenCodeWriteCallers();
      const work = Promise.resolve().then(() => execute(callers)).finally(() => { running.delete(target); });
      active = { work, callers };
      running.set(target, active);
    }
    if (owner && cleanup) active.callers.joinedBy(owner);
    else if (owner) active.callers.include(owner);
    return caller ? active.callers.join(active.work, caller.onAbort, caller.signal) : active.work;
  };
}
