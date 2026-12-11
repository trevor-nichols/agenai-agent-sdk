// One operation owns its SDK writes and the application calls waiting for them.
import type { AgentProviderOperationResult } from '@agen-ai/agent-runtime';

type Receipt = Pick<AgentProviderOperationResult, 'status' | 'error'>;
type Audience = 'none' | 'departed' | 'received';
export type CursorWriteWait = { depart(): void; receive(): void };
// The diagnostic one settlement owes once its audience left, and whether Cursor failed the call.
export type CursorLateReport = (() => void) & { readonly failed: boolean };
// A close or disposal joining a write as its own cleanup. A caller who left on its own before any joined keeps its
// report; once one has joined, a caller leaving leaves the write to it. Every cleanup joined to a write is one of its
// joint owners: while any owner's caller waits, that caller receives the settlement, and once one has received it
// nothing is reported. Only when every owner's caller left without it does it go to `offer`, once, and to a close's
// report first, which carries one report of close's outcome.
export type CursorCleanupWait = { readonly kind: 'close' | 'disposal'; offer(report: CursorLateReport): void };

export function createCursorJoinedWrite() {
  const callers = new Set<symbol>();
  const cleanups = new Map<CursorCleanupWait, { waiting: number; audience: Audience }>();
  const answered = new Set<CursorLateReport>();
  let audience: Audience = 'none';
  let claimed = false;
  let dispatched = false;
  const decision = Promise.withResolvers<Receipt>();

  const cleanupWaiting = () => [...cleanups.values()].some(({ waiting }) => waiting > 0);
  const owedCleanup = () => {
    if ([...cleanups.values()].some(state => state.waiting > 0 || state.audience === 'received')) return undefined;
    const owners = [...cleanups.keys()];
    return owners.find(({ kind }) => kind === 'close') ?? owners[0];
  };

  function report() {
    if (callers.size) return;
    for (const notify of answered) {
      if (claimed) {
        answered.delete(notify);
        notify();
        continue;
      }
      if (!cleanups.size || cleanupWaiting()) continue;
      answered.delete(notify);
      owedCleanup()?.offer(notify);
    }
  }

  function enter(cleanup?: CursorCleanupWait): CursorWriteWait {
    const waiter = Symbol();
    if (!cleanup) {
      callers.add(waiter);
      return {
        depart() {
          if (!callers.delete(waiter)) return;
          if (audience === 'none') audience = 'departed';
          if (!cleanups.size) claimed = true;
          report();
        },
        receive() {
          if (!callers.delete(waiter)) return;
          audience = 'received';
          answered.clear();
        },
      };
    }
    const state = cleanups.get(cleanup) ?? { waiting: 0, audience: 'none' };
    cleanups.set(cleanup, state);
    state.waiting++;
    let inside = true;
    const leave = (outcome: 'departed' | 'received') => {
      if (!inside) return;
      inside = false;
      state.waiting--;
      if (outcome === 'received' || state.audience === 'none') state.audience = outcome;
      report();
    };
    return { depart: () => leave('departed'), receive: () => leave('received') };
  }

  function observe<T>(settlement: Promise<T>, signal: AbortSignal | undefined, onAbort: () => T | PromiseLike<T>,
    { waiter = enter(), consume = true }: { waiter?: CursorWriteWait; consume?: boolean } = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let ended = false;
      const end = () => {
        if (ended) return false;
        ended = true;
        signal?.removeEventListener('abort', abort);
        return true;
      };
      const abort = () => {
        if (!end()) return;
        waiter.depart();
        try { resolve(onAbort()); } catch (cause) { reject(cause); }
      };
      const finish = () => {
        if (end()) {
          if (consume) waiter.receive();
          else waiter.depart();
        }
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      void settlement.then(result => { finish(); resolve(result); }, cause => { finish(); reject(cause); });
    });
  }

  return Object.freeze({
    enter, observe,
    get waiting() { return callers.size; },
    get dispatched() { return dispatched; },
    get abandoned() {
      if (callers.size || cleanupWaiting() || audience === 'received') return false;
      return claimed || owedCleanup() !== undefined;
    },
    register(answer: Promise<CursorLateReport>) {
      dispatched = true;
      decision.resolve({ status: 'accepted' });
      void answer.then(notify => {
        if (audience === 'received') return;
        answered.add(notify);
        report();
      });
    },
    unsent(result: Receipt) { decision.resolve(result); },
    wait<T extends Receipt>(settlement: Promise<T>, input?: {
      signal?: AbortSignal | undefined; onDeparture?: () => void; consume?: boolean;
    }): Promise<T | Receipt> {
      return observe<T | Receipt>(settlement, input?.signal, () => {
        input?.onDeparture?.();
        return Promise.race([decision.promise, settlement]);
      }, { consume: input?.consume ?? true });
    },
  });
}

export type CursorJoinedWrite = ReturnType<typeof createCursorJoinedWrite>;

// A close's own writes owe callers who left before they settled one report of its outcome, not one per write. It goes
// once the attempt has settled, on a settlement Cursor failed if one did, otherwise on the last.
export function createCursorCloseReport(attempt: Promise<unknown>): CursorCleanupWait {
  let carrier: CursorLateReport | undefined;
  let settled = false;
  let sent = false;
  const send = () => {
    if (!settled || !carrier || sent) return;
    sent = true;
    carrier();
  };
  const settle = () => { settled = true; send(); };
  void attempt.then(settle, settle);
  return {
    kind: 'close',
    offer(report) {
      if (sent) return;
      if (!carrier?.failed) carrier = report;
      // Settlements one departure hands over together are all offered before the report goes.
      if (settled) void Promise.resolve().then(send);
    },
  };
}
