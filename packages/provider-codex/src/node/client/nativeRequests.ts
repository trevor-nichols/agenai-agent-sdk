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
  /** The request's own native turn, which may belong to a child thread. */
  readonly origin: string | null;
  /** The native turn whose execution owns the request: running when it arrived, started after it, or reading it. */
  execution: string | null;
  /** Codex's own cancel, owed when that turn ends; the reading turn names the option Codex offered. */
  cancel: CodexAppServerResponse;
  /** Its execution's turn ended: the application's answer is refused, and only the provider's own is written. */
  withdrawn: boolean;
}

/** Bounds requests Codex never resolves and turns whose end is remembered; the oldest is retired first. */
const CODEX_NATIVE_REQUEST_LIMIT = 1_024;

function reserve(entries: Set<string>, key: string) {
  if (entries.size >= CODEX_NATIVE_REQUEST_LIMIT && !entries.has(key)) entries.delete(entries.keys().next().value!);
}

/**
 * Every server request is open from its arrival until `serverRequest/resolved` names it, its turn's
 * `turn/completed` arrives, or the connection ends. A session runs one native turn at a time, so every
 * request, whatever thread sent it, belongs to the execution of the turn running when it arrived or of the
 * next one started; that turn's `turn/completed` withdraws it and owes Codex's own cancel right then,
 * whoever is reading. The connection feeds it before anything reads.
 */
export function createCodexNativeRequestLedger(verifiedThreadId: () => string | undefined) {
  // Verified executions always belong to the bound thread. A request or completion can name a
  // different thread with the same turn ID. Ordinary sessions retain their turn-only matching.
  function turnKey(turnId: string, origin?: string) {
    const thread = verifiedThreadId();
    return JSON.stringify([thread === undefined ? null : origin ?? thread, turnId]);
  }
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
  const rememberRetired = (key: string) => {
    reserve(retiredAtIngress, key);
    retiredAtIngress.add(key);
  };
  const retireAtIngress = (key: string) => {
    rememberRetired(key);
    retire(key);
  };
  const settleWaiters = (turn: string) => {
    for (const resolve of turnEndWaiters.get(turn) ?? []) resolve();
    turnEndWaiters.delete(turn);
  };
  const endTurn = (turn: string): CodexAppServerResponse[] => {
    reserve(endedTurns, turn);
    endedTurns.add(turn);
    if (running === turn) running = null;
    settleWaiters(turn);
    const cancels: CodexAppServerResponse[] = [];
    for (const [key, entry] of open) {
      if (entry.origin === turn) retireAtIngress(key);
      else if (entry.execution === turn && !entry.withdrawn) {
        entry.withdrawn = true;
        rememberRetired(key);
        cancels.push(entry.cancel);
      }
    }
    return cancels;
  };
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
        const turnId = codexTurnId(message.params);
        const origin = turnId === undefined ? null : turnKey(turnId, codexString(message.params?.threadId));
        if (ended || (origin !== null && endedTurns.has(origin))) {
          retireAtIngress(key);
          return [];
        }
        open.set(key, {
          retired: false, replying: false, origin, execution: running, cancel: codexUnsurfacedRequestResponse(message), withdrawn: false,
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
        if (turnId !== undefined) {
          const consistent = params.turnId === undefined || params.turnId === turnId;
          const threadId = codexString(params.threadId);
          if (verifiedThreadId() !== undefined && (!consistent || threadId === undefined)) return [];
          return endTurn(turnKey(turnId, threadId));
        }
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
      if (turnId === null || ended) return;
      const turn = turnKey(turnId);
      if (endedTurns.has(turn)) return;
      running = turn;
      for (const entry of open.values()) entry.execution ??= turn;
    },
    /** The execution of native turn `turnId` surfaced request `id`, whose cancel names the option Codex offered. */
    claim(id: CodexJsonRpcId, turnId: string, cancel: CodexAppServerResponse): void {
      const entry = entryOf(id);
      if (!entry) return;
      entry.execution = turnKey(turnId);
      entry.cancel = cancel;
      entry.withdrawn ||= endedTurns.has(entry.execution);
    },
    /** Whether request `id` is still open: neither Codex nor a reply retired it. */
    holds: (id: CodexJsonRpcId): boolean => entryOf(id) !== undefined,
    /** Whether request `id` was retired before anything read it, so no reader opens it. */
    retiredAtIngress: (id: CodexJsonRpcId): boolean => retiredAtIngress.has(codexJsonRpcIdKey(id) ?? ''),
    /** Whether Codex's `turn/completed` for `turnId` arrived, read or not. */
    turnEnded: (turnId: string): boolean => endedTurns.has(turnKey(turnId)),
    /** Resolves once Codex's `turn/completed` for `turnId` arrived or the connection ended; rejects when `signal` aborts first. */
    turnEnd(turnId: string, signal?: AbortSignal): Promise<void> {
      const turn = turnKey(turnId);
      if (ended || endedTurns.has(turn)) return Promise.resolve();
      if (signal?.aborted) return Promise.reject(signal.reason);
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const waiters = turnEndWaiters.get(turn) ?? new Set<() => void>();
      const abort = () => {
        waiters.delete(settle);
        if (waiters.size === 0) turnEndWaiters.delete(turn);
        reject(signal!.reason);
      };
      const settle = () => {
        signal?.removeEventListener('abort', abort);
        resolve();
      };
      waiters.add(settle);
      turnEndWaiters.set(turn, waiters);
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
      for (const turn of [...turnEndWaiters.keys()]) settleWaiters(turn);
      for (const waiters of turnStartWaiters.values()) for (const settle of waiters) settle(null);
      turnStartWaiters.clear();
    },
  });
}
