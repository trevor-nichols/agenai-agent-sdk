// ------------------------------------------------------------------------------------------------
//                pausedStore.ts - The census's session store, with every write held on a latch
// ------------------------------------------------------------------------------------------------

import { createInMemoryAgentSessionStore, type AgentSessionStore } from "../../src/index.js";
import type { PausedCore } from "./pausedCore.js";

/** A store whose reads, writes, acknowledgements and deletes are latches, and which records who holds each record. */
export function createPausedStore(core: PausedCore, owner: () => unknown,
  deleted?: (sessionId: string, owner: unknown, liveOn: (instance: number) => number) => void) {
  const { hold } = core;
  const inner = createInMemoryAgentSessionStore();
  const stored = new Set<string>();
  /** The host whose acquisition holds each stored record: its own `superseded` would claim an ownership loss that never happened. */
  const holders = new Map<string, number>();
  /** The call whose acquisition first wrote each owner token: a record still naming it is that acquisition's own. */
  const tokenCalls = new Map<string, unknown>();
  const tokenHosts = new Map<string, number>();
  /** Each stored record's owner token, and the tokens whose save committed but whose acknowledgement the store lost. */
  const tokens = new Map<string, string>();
  const lostAcks = new Set<string>();
  const deletes: { readonly sessionId: string; readonly liveAtDelete: number; readonly owner: unknown }[] = [];
  const callerHost = () => (owner() as { host?: number } | undefined)?.host ?? 0;
  const store: AgentSessionStore = {
    async load(sessionId) {
      if (await hold("record_load", sessionId, callerHost()) !== "succeed") throw new Error(`The store could not read ${sessionId}.`);
      return inner.load(sessionId);
    },
    async save(record, expectedOwner) {
      if (await hold("record_save", record.sessionId, callerHost()) !== "succeed") throw new Error(`The store could not save ${record.sessionId}.`);
      await inner.save(record, expectedOwner);
      stored.add(record.sessionId);
      if (!tokenHosts.has(record.owner)) tokenHosts.set(record.owner, callerHost());
      holders.set(record.sessionId, tokenHosts.get(record.owner)!);
      if (!tokenCalls.has(record.owner)) tokenCalls.set(record.owner, owner());
      tokens.set(record.sessionId, record.owner);
      if (await hold("record_ack", record.sessionId, callerHost()) === "fail_owned") {
        lostAcks.add(record.owner);
        throw new Error(`The store saved ${record.sessionId} but lost the acknowledgement.`);
      }
    },
    async delete(sessionId, recordOwner) {
      if (await hold("record_delete", sessionId, callerHost()) !== "succeed") throw new Error(`The store could not delete ${sessionId}.`);
      const before = await inner.load(sessionId);
      await inner.delete(sessionId, recordOwner);
      if (before === null || await inner.load(sessionId) !== null) return;
      deletes.push({ sessionId, liveAtDelete: core.liveAnywhere(sessionId), owner: owner() });
      deleted?.(sessionId, owner(), (instance) => core.liveFor(instance, sessionId));
      stored.delete(sessionId);
      holders.delete(sessionId);
      tokens.delete(sessionId);
    },
  };
  return { store, stored, holders, tokenCalls, tokenHosts, tokens, lostAcks, deletes };
}
