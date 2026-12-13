// ------------------------------------------------------------------------------------------------
//                steeringEvidence.ts - Whether Codex's running turn recorded a steered input, read as messages arrive - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import { codexRecord, codexString, isCodexAppServerNotification, type CodexAppServerInboundMessage, type CodexJsonObject } from '../protocol.js';

/**
 * `recorded`: the turn recorded the steer as a `userMessage` item. `dropped`: the turn ended without a
 * `userMessage` carrying the steer's client id, so Codex discarded the input. `unconfirmed`: this Codex records
 * no client ids and the turn ended before a `userMessage` confirmed the steer by order. `unknown`: the
 * connection ended before Codex confirmed the input.
 */
export type CodexSteerEvidence = 'recorded' | 'dropped' | 'unconfirmed' | 'unknown';

export interface CodexSteerTarget {
  readonly threadId: string;
  readonly turnId: string;
  readonly clientId: string;
}

export interface CodexSteerWatch {
  readonly evidence: Promise<CodexSteerEvidence>;
  readonly disposition: () => CodexSteerEvidence | undefined;
  readonly dispose: () => void;
}

interface Watch {
  readonly target: CodexSteerTarget;
  readonly settle: (evidence: CodexSteerEvidence) => void;
}

/** The user message items one native turn recorded; the first is the turn's own input. */
interface TurnRecord {
  readonly own: string;
  readonly seen: Set<string>;
}

const ITEM_METHODS: ReadonlySet<string> = new Set(['item/started', 'item/completed']);
/** Bounds the turns whose user messages are remembered; the oldest is forgotten first. */
const CODEX_STEER_TURN_LIMIT = 1_024;

const turnKey = (threadId: unknown, turnId: unknown) => JSON.stringify([threadId, turnId]);

/**
 * Codex records steered input as a `userMessage` item of the running turn, or drops it when the turn ends first.
 * Whether this Codex records the steer's client id on that item is decided by the first `userMessage` the
 * connection sees: with it, only the exact id confirms a steer; without it, a `userMessage` the turn records
 * after its own input and after the steer's watch began confirms the oldest outstanding steer, and only one
 * steer is outstanding at a time. A watch begins in the same synchronous step that writes its `turn/steer`.
 */
export function createCodexSteeringEvidence() {
  const watches = new Set<Watch>();
  const turns = new Map<string, TurnRecord>();
  let recordsClientId: boolean | undefined;
  let ended = false;
  const confirmByOrder = (threadId: string, turnId: string) => {
    for (const watch of watches) {
      if (watch.target.threadId === threadId && watch.target.turnId === turnId) {
        watch.settle('recorded');
        return;
      }
    }
  };
  const observeUserMessage = (params: CodexJsonObject, item: CodexJsonObject) => {
    recordsClientId ??= Object.hasOwn(item, 'clientId');
    for (const watch of watches) {
      const { threadId, turnId, clientId } = watch.target;
      if (params.threadId === threadId && params.turnId === turnId && item.clientId === clientId) watch.settle('recorded');
    }
    const threadId = codexString(params.threadId);
    const turnId = codexString(params.turnId);
    const itemId = codexString(item.id);
    if (threadId === undefined || turnId === undefined || itemId === undefined) return;
    const key = turnKey(threadId, turnId);
    const turn = turns.get(key);
    if (!turn) {
      if (turns.size >= CODEX_STEER_TURN_LIMIT) turns.delete(turns.keys().next().value!);
      turns.set(key, { own: itemId, seen: new Set([itemId]) });
      return;
    }
    if (turn.seen.has(itemId)) return;
    turn.seen.add(itemId);
    if (recordsClientId === false) confirmByOrder(threadId, turnId);
  };
  const observeTurnEnd = (params: CodexJsonObject) => {
    const turnId = codexRecord(params.turn).id;
    turns.delete(turnKey(params.threadId, turnId));
    for (const watch of watches) {
      if (watch.target.threadId === params.threadId && watch.target.turnId === turnId) {
        watch.settle(recordsClientId === false ? 'unconfirmed' : 'dropped');
      }
    }
  };
  return Object.freeze({
    /** A steer may go out only when this Codex records client ids or no other steer awaits its record. */
    admits: (): boolean => recordsClientId === true || watches.size === 0,
    watch(target: CodexSteerTarget): CodexSteerWatch {
      const { promise, resolve } = Promise.withResolvers<CodexSteerEvidence>();
      let seen: CodexSteerEvidence | undefined;
      const watch: Watch = {
        target,
        settle(evidence) {
          if (seen !== undefined) return;
          seen = evidence;
          watches.delete(watch);
          resolve(evidence);
        },
      };
      if (ended) {
        watch.settle('unknown');
      } else {
        watches.add(watch);
      }
      return { evidence: promise, disposition: () => seen, dispose: () => watch.settle('unknown') };
    },
    observe(message: CodexAppServerInboundMessage): void {
      if (!isCodexAppServerNotification(message)) return;
      const params = codexRecord(message.params);
      if (message.method === 'turn/completed') observeTurnEnd(params);
      const item = codexRecord(params.item);
      if (ITEM_METHODS.has(message.method) && item.type === 'userMessage') observeUserMessage(params, item);
    },
    hasOpen: (): boolean => watches.size > 0,
    end(): void {
      ended = true;
      for (const watch of [...watches]) watch.settle('unknown');
    },
  });
}
