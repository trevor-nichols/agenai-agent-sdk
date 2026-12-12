// ------------------------------------------------------------------------------------------------
//                nativeRequests.ts - Codex server requests as they arrive, open until Codex retires them - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import {
  codexJsonRpcIdKey,
  codexRecord,
  codexString,
  codexTurnId,
  isCodexAppServerNotification,
  isCodexAppServerRequest,
  type CodexAppServerInboundMessage,
  type CodexAppServerResponse,
  type CodexJsonRpcId,
  type CodexJsonValue,
} from '../protocol.js';
import { codexUnsurfacedRequestResponse } from '../resolutionCodec.js';

/**
 * `delivered`: the reply was written while Codex still held the request. `unavailable`: Codex had retired it
 * (or it was already answered) before dispatch, so nothing was written. `retired`: Codex retired it while the
 * write was in flight. `failed`: the write of an application's answer failed. `closed`: the session's close had
 * begun, so the application's answer was not written.
 */
export type CodexReplyDelivery = 'delivered' | 'unavailable' | 'retired' | 'failed' | 'closed';

interface Entry {
  retired: boolean;
  replying: boolean;
  readonly turnId: string | null;
  /** The native turn whose execution owns the request: running when it arrived, started after it, or reading it. */
  execution: string | null;
  /** Codex's own cancel, owed when that turn ends; the reading turn names the option Codex offered. */
  cancel: CodexAppServerResponse;
  /** Its execution's turn ended: the application's answer is refused, and only the provider's own is written. */
  withdrawn: boolean;
}

/** Bounds requests Codex never resolves and turns whose end is remembered; the oldest is retired first. */
const CODEX_NATIVE_REQUEST_LIMIT = 1_024;

const remember = (set: Set<string>, key: string) => {
  if (set.size >= CODEX_NATIVE_REQUEST_LIMIT) set.delete(set.values().next().value!);
  set.add(key);
};

/**
 * Every server request is open from its arrival until `serverRequest/resolved` names it, its turn's
 * `turn/completed` arrives, or the connection ends. A session runs one native turn at a time, so every
 * request, whatever thread sent it, belongs to the execution of the turn running when it arrived or of the
 * next one started; that turn's `turn/completed` withdraws it and owes Codex's own cancel right then,
 * whoever is reading. The connection feeds it before anything reads.
 */
export function createCodexNativeRequestLedger() {
  const open = new Map<string, Entry>();
  const endedTurns = new Set<string>();
  /** Requests retired before a reader could open them: Codex resolved them, or their turn or execution ended. */
  const retiredAtIngress = new Set<string>();
  const turnEndWaiters = new Map<string, Set<() => void>>();
  /** Waits for the next native turn Codex starts on a thread, each settled by Codex's own `turn/started`. */
  const turnStartWaiters = new Map<string, Set<(turnId: string | null) => void>>();
  /** The native turn the session's latest `turn/start` started, until Codex ends it. */
  let running: string | null = null;
  let ended = false;
  const retire = (key: string) => {
    const entry = open.get(key);
    if (!entry) return;
    entry.retired = true;
    open.delete(key);
  };
  const retireAtIngress = (key: string) => {
    remember(retiredAtIngress, key);
    retire(key);
  };
  const settleWaiters = (turnId: string) => {
    for (const resolve of turnEndWaiters.get(turnId) ?? []) resolve();
    turnEndWaiters.delete(turnId);
  };
  const endTurn = (turnId: string): CodexAppServerResponse[] => {
    remember(endedTurns, turnId);
    if (running === turnId) running = null;
    settleWaiters(turnId);
    const cancels: CodexAppServerResponse[] = [];
    for (const [key, entry] of open) {
      if (entry.turnId === turnId) retireAtIngress(key);
      else if (entry.execution === turnId && !entry.withdrawn) {
        entry.withdrawn = true;
        remember(retiredAtIngress, key);
        cancels.push(entry.cancel);
      }
    }
    return cancels;
  };
  const turnEnded = (turnId: string | null) => turnId !== null && endedTurns.has(turnId);
  const entryOf = (id: CodexJsonRpcId) => {
    const key = codexJsonRpcIdKey(id);
    return key === undefined ? undefined : open.get(key);
  };
  return Object.freeze({
    /** Records one inbound message; returns Codex's own cancels a turn's end owes, for the connection to write now. */
    observe(message: CodexAppServerInboundMessage): readonly CodexAppServerResponse[] {
      if (isCodexAppServerRequest(message)) {
        const key = codexJsonRpcIdKey(message.id);
        if (key === undefined) return [];
        retire(key);
        retiredAtIngress.delete(key);
        const turnId = codexTurnId(message.params) ?? null;
        if (ended || turnEnded(turnId)) {
          retireAtIngress(key);
          return [];
        }
        open.set(key, {
          retired: false, replying: false, turnId, execution: running, cancel: codexUnsurfacedRequestResponse(message), withdrawn: false,
        });
        return [];
      }
      if (!isCodexAppServerNotification(message)) return [];
      const params = codexRecord(message.params);
      if (message.method === 'serverRequest/resolved') {
        const key = codexJsonRpcIdKey(params.requestId);
        if (key !== undefined) retireAtIngress(key);
      } else if (message.method === 'turn/completed') {
        const turnId = codexString(codexRecord(params.turn).id);
        if (turnId !== undefined) return endTurn(turnId);
      } else if (message.method === 'turn/started') {
        const threadId = codexString(params.threadId);
        const turnId = codexString(codexRecord(params.turn).id);
        const waiters = threadId === undefined ? undefined : turnStartWaiters.get(threadId);
        if (waiters && turnId !== undefined) {
          turnStartWaiters.delete(threadId!);
          for (const settle of waiters) settle(turnId);
        }
      }
      return [];
    },
    /** The next native turn Codex starts on `threadId` from now, whoever reads; null once cancelled or the connection ended. */
    watchTurnStart(threadId: string): { readonly turn: Promise<string | null>; readonly cancel: () => void } {
      if (ended) return { turn: Promise.resolve(null), cancel: () => undefined };
      const { promise, resolve } = Promise.withResolvers<string | null>();
      const waiters = turnStartWaiters.get(threadId) ?? new Set<(turnId: string | null) => void>();
      waiters.add(resolve);
      turnStartWaiters.set(threadId, waiters);
      return {
        turn: promise,
        cancel() {
          waiters.delete(resolve);
          if (waiters.size === 0 && turnStartWaiters.get(threadId) === waiters) turnStartWaiters.delete(threadId);
          resolve(null);
        },
      };
    },
    /** Codex answered the session's `turn/start`: its turn owns every request no execution owns yet. */
    started(result: CodexJsonValue): void {
      const turnId = codexString(codexRecord(codexRecord(result).turn).id) ?? null;
      if (turnId === null || ended || turnEnded(turnId)) return;
      running = turnId;
      for (const entry of open.values()) entry.execution ??= turnId;
    },
    /** The execution of native turn `turnId` surfaced request `id`, whose cancel names the option Codex offered. */
    claim(id: CodexJsonRpcId, turnId: string, cancel: CodexAppServerResponse): void {
      const entry = entryOf(id);
      if (!entry) return;
      entry.execution = turnId;
      entry.cancel = cancel;
      entry.withdrawn ||= turnEnded(turnId);
    },
    /** Whether request `id` is still open: neither Codex nor a reply retired it. */
    holds: (id: CodexJsonRpcId): boolean => entryOf(id) !== undefined,
    /** Whether request `id` was retired before anything read it, so no reader opens it. */
    retiredAtIngress: (id: CodexJsonRpcId): boolean => retiredAtIngress.has(codexJsonRpcIdKey(id) ?? ''),
    /** Whether Codex's `turn/completed` for `turnId` arrived, read or not. */
    turnEnded: (turnId: string): boolean => turnEnded(turnId),
    /** Resolves once Codex's `turn/completed` for `turnId` arrived or the connection ended; rejects when `signal` aborts first. */
    turnEnd(turnId: string, signal?: AbortSignal): Promise<void> {
      if (ended || endedTurns.has(turnId)) return Promise.resolve();
      if (signal?.aborted) return Promise.reject(signal.reason);
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const waiters = turnEndWaiters.get(turnId) ?? new Set<() => void>();
      const abort = () => {
        waiters.delete(settle);
        if (waiters.size === 0) turnEndWaiters.delete(turnId);
        reject(signal!.reason);
      };
      const settle = () => {
        signal?.removeEventListener('abort', abort);
        resolve();
      };
      waiters.add(settle);
      turnEndWaiters.set(turnId, waiters);
      signal?.addEventListener('abort', abort, { once: true });
      return promise;
    },
    /** Writes one reply to request `id` while Codex holds it, refusing an application's to a withdrawn one; a failed write throws. */
    async reply(id: CodexJsonRpcId, write: () => Promise<void>, application = false): Promise<Exclude<CodexReplyDelivery, 'failed' | 'closed'>> {
      const key = codexJsonRpcIdKey(id);
      const entry = entryOf(id);
      if (!entry || entry.replying || (application && entry.withdrawn)) return 'unavailable';
      entry.replying = true;
      try {
        await write();
      } finally {
        if (open.get(key!) === entry) open.delete(key!);
      }
      return entry.retired || (application && entry.withdrawn) ? 'retired' : 'delivered';
    },
    hasOpen: (): boolean => open.size > 0 || turnEndWaiters.size > 0 || turnStartWaiters.size > 0,
    end(): void {
      ended = true;
      running = null;
      for (const key of [...open.keys()]) retire(key);
      for (const turnId of [...turnEndWaiters.keys()]) settleWaiters(turnId);
      for (const waiters of turnStartWaiters.values()) for (const settle of waiters) settle(null);
      turnStartWaiters.clear();
    },
  });
}
