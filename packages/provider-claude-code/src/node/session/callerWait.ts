/** A public caller can leave independently of the underlying work and any other callers. */
export function waitForClaudeCodeCaller<Result, Departed = never>(
  work: Promise<Result>, signal?: AbortSignal, departed?: () => Departed,
  leave?: (abandoned: boolean | 'owed') => void,
  settled?: (value: Result) => boolean | 'owed',
): Promise<Result | Departed> {
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (abandoned: boolean | 'owed') => {
      if (finished) return false;
      finished = true;
      signal?.removeEventListener('abort', abort);
      leave?.(abandoned);
      return true;
    };
    const abort = () => {
      if (!finish(true)) return;
      try {
        if (departed) resolve(departed());
        else reject(signal?.reason);
      } catch (error) {
        reject(error);
      }
    };
    void work.then((value) => { if (finish(settled?.(value) ?? false)) resolve(value); },
      (error: unknown) => { if (finish(false)) reject(error); });
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

type Report = (operation: string, outcome: string) => void;
/**
 * How a waiter leaves: `false` with its result, `true` abandoning it, `owed` told that the rest goes on owed (close's or disposal's
 * deadline result): it heard the settlements so far and abandons the rest, `handed` neither: its owner's successors (close's callers)
 * receive or abandon what it held. `released`, never a departure: a waiter still reading heard the settlements so far.
 */
export type ClaudeCodeDeparture = boolean | 'released' | 'owed' | 'handed';
type ClaudeCodeReceiptUpdate = (departed: ClaudeCodeDeparture) => void;

/** One operation's application waiters, independent of the promises that settle its native writes. */
export interface ClaudeCodeWriteOwner {
  readonly active: number;
  readonly abandoned: boolean;
  readonly receipts: Set<ClaudeCodeReceiptUpdate>;
  /** The owners `handOver` gave this owner's writes to: they hold its receipts with it. */
  readonly successors: ReadonlySet<ClaudeCodeWriteOwner>;
  enter(): (departed: ClaudeCodeDeparture) => void;
  /** Its waiter received every settlement already known and stays for the rest (a turn reader receiving its turn's start). */
  received(): void;
  /** The session's close took its callers' place: `owners` hold every receipt this owner holds, and every later one. */
  handOver(owners: readonly ClaudeCodeWriteOwner[]): void;
}

export function createClaudeCodeWriteOwner(): ClaudeCodeWriteOwner {
  let active = 0;
  let abandoned = false;
  const receipts = new Set<ClaudeCodeReceiptUpdate>();
  const successors = new Set<ClaudeCodeWriteOwner>();
  return {
    get active() { return active; },
    get abandoned() { return abandoned; },
    receipts,
    successors,
    enter() {
      active += 1;
      let left = false;
      return (departed: ClaudeCodeDeparture) => {
        if (left) return;
        left = true;
        active -= 1;
        abandoned ||= departed === true || departed === 'owed';
        for (const update of receipts) update(departed);
      };
    },
    received() {
      for (const update of receipts) update('released');
    },
    handOver(owners) {
      for (const owner of owners) {
        if (owner === claudeCodeBackgroundWrite) continue;
        successors.add(owner);
        for (const update of receipts) owner.receipts.add(update);
      }
    },
  };
}

export type ClaudeCodeWriteOwners = readonly [ClaudeCodeWriteOwner, ...ClaudeCodeWriteOwner[]];
export const claudeCodeBackgroundWrite = createClaudeCodeWriteOwner();

/**
 * The instance's disposal stops `owner`'s write as it begins (`instance` aborts, before any wait the abort ends): the write becomes
 * `disposal`'s too only if a caller still waits then, and one who left on its own keeps its report. Returns the release for its end.
 */
export function joinClaudeCodeDisposal(owner: ClaudeCodeWriteOwner, instance: AbortSignal | undefined, disposal: ClaudeCodeWriteOwner) {
  const disposing = () => { if (owner.active > 0) owner.handOver([disposal]); };
  instance?.addEventListener('abort', disposing, { once: true });
  return () => { instance?.removeEventListener('abort', disposing); };
}

/**
 * Close's own writes (its interrupt, its restores, the stops it retries) owe callers who left before they settled one report of close's
 * outcome, not one per write (09:37). Each write's report is offered as it settles unreceived, and one goes once Claude Code's end has
 * settled them: on a failed restore, else on any failed write, else on the last. Before close begins a report goes as it is.
 */
export function createClaudeCodeCloseOutcome() {
  const taken = new WeakSet<ClaudeCodeWriteOwner>();
  let carrier: { readonly send: () => void; readonly rank: number } | undefined;
  let state: 'open' | 'closing' | 'ended' | 'sent' = 'open';
  const send = () => {
    if (state !== 'ended' || !carrier) return;
    state = 'sent';
    carrier.send();
  };
  /** `rank`: 2 for a restore that failed, 1 for another write that failed (refused or never answered), 0 otherwise. */
  const carry = (send: () => void, rank: number) => {
    if (state === 'open') return send();
    if (state === 'sent') return;
    if (!carrier || rank >= carrier.rank) carrier = { send, rank };
    if (state === 'ended') queueMicrotask(send);
  };
  return Object.freeze({
    /** Close began; its own writes have settled once `ended` (Claude Code's end) has. */
    begin(ended: Promise<unknown>) {
      if (state !== 'open') return;
      state = 'closing';
      const settle = () => { state = 'ended'; send(); };
      void ended.then(settle, settle);
    },
    /** `owner`'s writes are close's own from now on: its own interrupt, or one in flight it took. */
    take(owner: ClaudeCodeWriteOwner) { taken.add(owner); },
    carry,
    /** A write's late report: close's one report while `owner` is close's, otherwise its own. */
    report: (owner: ClaudeCodeWriteOwner, report: Report): Report => (operation, outcome) => {
      if (taken.has(owner)) carry(() => report(operation, outcome), outcome === 'answered' ? 0 : 1);
      else report(operation, outcome);
    },
  });
}

/**
 * Close taking over what the session's own stop (a reason `closing` recognizes) ended: `departure` hands a stopped operation's writes to
 * close's `owners`, and a settlement before close's callers have `arrived` (the provider's close called) waits for them. Any other abort
 * abandons them.
 */
export function createClaudeCodeCloseHandOver(owners: ClaudeCodeWriteOwners, closing: (reason: unknown) => boolean) {
  const arriving = createClaudeCodeWriteOwner();
  let held: ((departed: ClaudeCodeDeparture) => void) | undefined;
  let arrived = false;
  return Object.freeze({
    departure(owner: ClaudeCodeWriteOwner, signal: AbortSignal | undefined): true | 'handed' {
      if (!closing(signal?.reason)) return true;
      if (!arrived) held ??= arriving.enter();
      owner.handOver([arriving, ...owners]);
      return 'handed';
    },
    arrived() {
      arrived = true;
      const release = held;
      held = undefined;
      release?.('handed');
    },
  });
}

/**
 * Observes one write's native settlement exactly once: a waiter that receives its result, or hears it while released or as it is told
 * `owed`, observes it; once no waiter is left and one abandoned it (or was told `owed` before it settled), one late report does. A waiter present at the settlement has not received it until
 * its own wait returns, so it can still abandon it first. `attached`: a waiter of `owners` present at the settlement observes it then
 * (a turn reader, as its prompt is taken); a successor's waiter (close's caller) does not, as close returns only close's outcome.
 */
export function ownClaudeCodeReceipt<Result>(owners: ClaudeCodeWriteOwners, operation: string,
  receipt: Promise<Result>, outcomeOf: (result: Result) => string, report: Report, attached = false): void {
  if (owners.every((owner) => owner === claudeCodeBackgroundWrite)) return;
  let outcome: string | undefined;
  let delivered = false;
  const holders = () => owners.flatMap((owner) => [owner, ...owner.successors]);
  function deliver(late: boolean) {
    delivered = true;
    for (const owner of holders()) owner.receipts.delete(update);
    if (late) report(operation, outcome!);
  }
  function decide() {
    if (delivered || outcome === undefined) return;
    const held = holders();
    const waiting = held.some((owner) => owner.active > 0);
    if (waiting && !(attached && owners.some((owner) => owner.active > 0))) return;
    deliver(!waiting && held.some((owner) => owner.abandoned));
  }
  function update(departed: ClaudeCodeDeparture) {
    if (delivered) return;
    if (departed === false || ((departed === 'released' || departed === 'owed') && outcome !== undefined)) deliver(false);
    else decide();
  }
  for (const owner of holders()) if (owner !== claudeCodeBackgroundWrite) owner.receipts.add(update);
  const settle = (result: string) => { outcome = result; decide(); };
  void receipt.then((result) => settle(outcomeOf(result)), () => settle('failed'));
}
