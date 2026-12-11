// ------------------------------------------------------------------------------------------------
//                ingressLedger.ts - OpenCode's executions and inbox entries as its events arrive, whoever reads them (D46, D49) - Dependencies: none
// ------------------------------------------------------------------------------------------------

import type { OpenCodeEvent } from './events/stream.js';
import { nativeId, nativeRecord } from './events/types.js';

export type OpenCodeExecutionEnd = 'succeeded' | 'failed' | 'interrupted' | 'deleted';

const ENDS: Readonly<Record<string, OpenCodeExecutionEnd>> = Object.freeze({
  'session.execution.succeeded': 'succeeded',
  'session.execution.failed': 'failed',
  'session.execution.interrupted': 'interrupted',
  'session.deleted': 'deleted',
});

/** The event ends its session's execution, and with it every request the session holds. */
export function openCodeExecutionEnd(event: OpenCodeEvent): OpenCodeExecutionEnd | undefined {
  return ENDS[event.type];
}

export interface OpenCodeExecutionState {
  /** Executions this connection saw OpenCode start for the session, the running one included. */
  readonly epoch: number;
  readonly running: boolean;
  /** The last end seen, and the execution it ended. */
  readonly last?: Readonly<{ epoch: number; end: OpenCodeExecutionEnd }>;
}

export type OpenCodeInboxPurpose = 'prompt' | 'steer' | 'compaction';
export type OpenCodeInboxOwner = Readonly<{ sessionId: string; purpose: OpenCodeInboxPurpose }>;

/** What OpenCode reported about an entry; `delivered` names the execution of its session that took it. */
export type OpenCodeInboxState = Readonly<{ kind: 'pending' }> | Readonly<{ kind: 'delivered'; epoch: number }> | Readonly<{ kind: 'cancelled' }>;

export interface OpenCodeInboxEntry extends OpenCodeInboxOwner {
  readonly inboxId: string;
  readonly state: OpenCodeInboxState;
  /** OpenCode confirmed the withdrawal or deleted the entry's owning session. */
  readonly released: boolean;
}

const IDLE: OpenCodeExecutionState = Object.freeze({ epoch: 0, running: false });
/** Sessions followed at once; past it the least recently active one is forgotten. */
const SESSIONS_LIMIT = 1_024;
/** Settled entries, and events about entries whose acceptance was not recorded yet, remembered past their settlement. */
const SETTLED_MEMORY = 256;

function bounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  if (map.size >= limit) map.delete(map.keys().next().value!);
  map.set(key, value);
}

/**
 * Fed by the router with every event of a known session before anything is routed or queued, so what it records does not
 * depend on whether a turn or an operation is reading. `onEnded` retires the session's requests.
 */
export function createOpenCodeIngressLedger(input: { readonly onEnded: (sessionId: string) => void }) {
  const executions = new Map<string, OpenCodeExecutionState>();
  const entries = new Map<string, OpenCodeInboxEntry>();
  const inboxListeners = new Set<() => void>();
  const notifyInbox = () => { for (const listener of inboxListeners) listener(); };
  /** Delivered or cancelled before the provider recorded the entry's acceptance. */
  const early = new Map<string, OpenCodeInboxState>();
  let blind = false;
  let change = Promise.withResolvers<void>();
  const compactions = new Map<string, () => void>();
  type Interruption = { pending: Set<() => void>; observed: boolean };
  const interruptions = new Map<string, Interruption>();
  const executionEnds = new Map<string, Set<(end: OpenCodeExecutionEnd) => void>>();
  const decideInterruption = ({ pending, observed }: Interruption) => {
    if (observed && pending.size === 1) pending.values().next().value?.();
  };
  type Submission = { accept: (id: string) => void; identify: (id: string, pending: boolean) => Promise<string | undefined> };
  const prompts = new Map<string, Map<string, Submission>>();
  const watch = (map: Map<string, () => void>, key: string) => {
    const seen = Promise.withResolvers<void>();
    map.set(key, seen.resolve);
    return { seen: seen.promise, cancel() { if (map.get(key) === seen.resolve) map.delete(key); } };
  };

  // One canonical read per candidate, regardless of how many writes are awaiting attribution.
  function identify(session: string, message: string, pending: boolean) {
    const waiting = prompts.get(session);
    const reader = waiting?.values().next().value;
    if (!reader) return;
    void reader.identify(message, pending).then((tag) => {
      if (tag) waiting?.get(tag)?.accept(message);
    }, () => undefined);
  }

  const execution = (sessionId: string) => executions.get(sessionId) ?? IDLE;
  const notify = () => { change.resolve(); change = Promise.withResolvers<void>(); };
  const settle = (inboxId: string, state: OpenCodeInboxState) => {
    const entry = entries.get(inboxId);
    if (!entry) bounded(early, inboxId, state, SETTLED_MEMORY);
    else if (entry.state.kind === 'pending') {
      entries.set(inboxId, { ...entry, state });
      notifyInbox();
    }
  };

  return Object.freeze({
    observe(event: OpenCodeEvent, sessionId: string): void {
      if (event.type === 'session.inbox.enqueued') {
        const item = nativeRecord(event.data.item);
        const id = nativeId(event.data.inboxID);
        if (id && item?.type === 'compaction') compactions.get(JSON.stringify([sessionId, id]))?.();
        if (id && item?.type === 'user') identify(sessionId, id, true);
      }
      const previous = execution(sessionId);
      const end = openCodeExecutionEnd(event);
      if (event.type === 'session.execution.started') {
        bounded(executions, sessionId, { ...previous, epoch: previous.epoch + 1, running: true }, SESSIONS_LIMIT);
      } else if (end) {
        bounded(executions, sessionId, { epoch: previous.epoch, running: false, last: { epoch: previous.epoch, end } }, SESSIONS_LIMIT);
        const key = JSON.stringify([sessionId, previous.epoch]);
        const interruption = interruptions.get(key);
        if (interruption) {
          interruptions.delete(key);
          interruption.observed = end === 'interrupted' && event.data.reason === 'user';
          decideInterruption(interruption);
        }
        for (const finish of executionEnds.get(key) ?? []) finish(end);
        if (end === 'deleted') {
          for (const [inboxId, entry] of entries) {
            if (entry.sessionId === sessionId && entry.state.kind === 'pending') entries.set(inboxId, { ...entry, released: true });
          }
          notifyInbox();
        }
        input.onEnded(sessionId);
      } else if (event.type === 'session.inbox.delivered' || event.type === 'session.inbox.cancelled') {
        const inboxId = nativeId(event.data.inboxID);
        if (!inboxId) return;
        if (event.type === 'session.inbox.delivered') identify(sessionId, inboxId, false);
        settle(inboxId, event.type === 'session.inbox.delivered' ? { kind: 'delivered', epoch: previous.epoch } : { kind: 'cancelled' });
      } else return;
      notify();
    },
    enqueued(sessionId: string, id: string, identify?: Submission['identify'], accepted?: Submission['accept']) {
      if (!identify) {
        const compact = watch(compactions, JSON.stringify([sessionId, id]));
        return { seen: compact.seen.then(() => { accepted?.(id); return id; }), cancel: compact.cancel };
      }
      const waiting = prompts.get(sessionId) ?? new Map<string, Submission>();
      const seen = Promise.withResolvers<string>();
      waiting.set(id, { accept(message) {
        accepted?.(message);
        seen.resolve(message);
      }, identify });
      prompts.set(sessionId, waiting);
      return { seen: seen.promise, cancel() {
        waiting.delete(id);
        if (!waiting.size && prompts.get(sessionId) === waiting) prompts.delete(sessionId);
      } };
    },
    executionEnded(sessionId: string, epoch: number) {
      const key = JSON.stringify([sessionId, epoch]);
      const waiting = executionEnds.get(key) ?? new Set<(end: OpenCodeExecutionEnd) => void>();
      const { promise: seen, resolve } = Promise.withResolvers<OpenCodeExecutionEnd>();
      waiting.add(resolve);
      executionEnds.set(key, waiting);
      return { seen, cancel() {
        waiting.delete(resolve);
        if (waiting.size === 0) executionEnds.delete(key);
      } };
    },
    interrupted(sessionId: string, epoch: number) {
      // OpenCode's event has no write identity. A reset leaves that write among the candidates.
      const key = JSON.stringify([sessionId, epoch]);
      const interruption = interruptions.get(key) ?? { pending: new Set<() => void>(), observed: false };
      interruptions.set(key, interruption);
      const seen = Promise.withResolvers<void>();
      let observed = false;
      const confirm = () => { observed = true; seen.resolve(); };
      interruption.pending.add(confirm);
      return { seen: seen.promise, observed: () => observed, cancel() {
        interruption.pending.delete(confirm);
        if (!interruption.pending.size && interruptions.get(key) === interruption) interruptions.delete(key);
        decideInterruption(interruption);
      } };
    },
    /** The stream failed or the connection was released: no later event can arrive. */
    blind(): void { blind = true; prompts.clear(); compactions.clear(); interruptions.clear(); notify(); },
    isBlind: () => blind,
    execution,
    accept(inboxId: string, owner: OpenCodeInboxOwner): void {
      const state = early.get(inboxId) ?? { kind: 'pending' as const };
      early.delete(inboxId);
      entries.delete(inboxId);
      entries.set(inboxId, { inboxId, ...owner, state, released: execution(owner.sessionId).last?.end === 'deleted' });
      const settled = [...entries.values()].filter((entry) => entry.state.kind !== 'pending' || entry.released);
      for (const entry of settled.slice(0, Math.max(0, settled.length - SETTLED_MEMORY))) entries.delete(entry.inboxId);
      notify();
    },
    released(inboxId: string): void {
      const entry = entries.get(inboxId);
      if (entry) entries.set(inboxId, { ...entry, released: true });
      notifyInbox();
      notify();
    },
    /** Wakes teardown when inbox evidence releases an obligation while a DELETE still waits for its own reply. */
    onInboxSettlement(listener: () => void) {
      inboxListeners.add(listener);
      return () => { inboxListeners.delete(listener); };
    },
    entry: (inboxId: string): OpenCodeInboxEntry | undefined => entries.get(inboxId),
    /** Entries OpenCode may still hold: accepted, and neither delivered, cancelled nor released. */
    pending: (): readonly OpenCodeInboxEntry[] => [...entries.values()].filter((entry) => entry.state.kind === 'pending' && !entry.released),
    /** The entry most recently accepted for that session and purpose: a running turn's prompt. */
    latest: (sessionId: string, purpose: OpenCodeInboxPurpose): OpenCodeInboxEntry | undefined =>
      [...entries.values()].reverse().find((entry) => entry.sessionId === sessionId && entry.purpose === purpose),
    /** Settles at the next change this ledger records, after `waitMs`, or when `signal` aborts. */
    async changed(waitMs: number, signal?: AbortSignal): Promise<void> {
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      await Promise.race([change.promise, new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, waitMs));
        onAbort = resolve;
        signal?.addEventListener('abort', onAbort, { once: true });
      })]);
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    },
  });
}

export type OpenCodeIngressLedger = ReturnType<typeof createOpenCodeIngressLedger>;
