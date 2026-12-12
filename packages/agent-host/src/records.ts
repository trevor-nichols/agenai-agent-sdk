// ------------------------------------------------------------------------------------------------
//                records.ts - Owner-conditioned writes of session records and a handle's hold on one - Dependencies: host errors
// ------------------------------------------------------------------------------------------------

import { cleanupError, hostCode, hostError, isHostCleanup } from "./errors.js";
import { refused, settled, uncertain, type Outcome } from "./outcome.js";
import type { AgentHostSessionRecord, AgentSessionStore } from "./types.js";

/** Each acquisition of a record, by opening or resuming it, holds it under a fresh owner. */
export const newRecordOwner = () => `owner:${globalThis.crypto.randomUUID()}`;

export const supersededError = (sessionId: string) => hostError("agent_host_session_superseded",
  `Another acquisition holds the record of session ${sessionId}; this handle no longer owns it.`);

/** A store's conflict refusal, as the store boundary reports it. */
export const isConflict = (error: unknown) => hostCode(error) === "agent_host_store_conflict";

const conflicted = (outcome: Outcome) => outcome.kind === "refused" && isConflict(outcome.error);

/**
 * Writes `record` while `expectedOwner` holds it. A conflict is a refusal; any other throw may have committed after all,
 * so a read-back decides: a record holding this write's owner is ours, any other record refuses, and a store that cannot
 * be read leaves the write uncertain.
 */
export async function writeRecord(store: AgentSessionStore, record: AgentHostSessionRecord, expectedOwner: string | null): Promise<Outcome> {
  try {
    await store.save(record, expectedOwner);
    return settled();
  } catch (error) {
    if (isConflict(error)) return refused(error);
    try {
      return (await store.load(record.sessionId))?.owner === record.owner ? settled() : refused(error);
    } catch {
      return uncertain(error);
    }
  }
}

/** Deletes the record while `record.owner` holds it: an absent record is already deleted, a conflict refuses, a throw is uncertain. */
export async function releaseRecord(store: AgentSessionStore, record: AgentHostSessionRecord): Promise<Outcome> {
  try {
    await store.delete(record.sessionId, record.owner);
    return settled();
  } catch (error) {
    return isConflict(error) ? refused(error) : uncertain(error);
  }
}

/**
 * A handle's hold on its record: the owner it last wrote, and a claim whose write is uncertain until a read-back. Only a
 * conflict, or a read-back naming another owner or none, shows ownership loss; a store error leaves the hold to retry.
 * No lease holds the record between the read-back and a native resume, so one live host per store is the supported
 * deployment.
 */
export function createRecordHold(store: AgentSessionStore, initial: AgentHostSessionRecord) {
  let held = initial;
  let candidate: AgentHostSessionRecord | null = null;
  /** `false` when the read-back shows neither the held owner nor the uncertain candidate. */
  const reconcile = async (): Promise<boolean> => {
    if (candidate === null) return true;
    const owner = (await store.load(held.sessionId))?.owner ?? null;
    const claimed = candidate;
    candidate = null;
    if (owner === claimed.owner) held = claimed;
    return owner === held.owner;
  };
  return Object.freeze({
    record: () => held,
    /** Takes the record over under a fresh owner; refused, as superseded, only on evidence that another owner holds it. */
    async claim(): Promise<void> {
      if (!await reconcile()) throw supersededError(held.sessionId);
      const next = Object.freeze({ ...held, owner: newRecordOwner(), updatedAt: new Date().toISOString() });
      const outcome = await writeRecord(store, next, held.owner);
      if (outcome.kind === "settled") {
        held = next;
        return;
      }
      if (outcome.kind === "uncertain") candidate = next;
      throw conflicted(outcome) ? supersededError(held.sessionId) : outcome.error;
    },
    /** Reads an acknowledged claim back before a native resume: another owner, or no record, means it was taken over. */
    async confirm(): Promise<void> {
      if ((await store.load(held.sessionId))?.owner !== held.owner) throw supersededError(held.sessionId);
    },
    /** Deletes the record this hold owns; `false` when the evidence shows another acquisition holds it. */
    async release(): Promise<boolean> {
      if (!await reconcile()) return false;
      const outcome = await releaseRecord(store, held);
      if (outcome.kind === "uncertain") throw outcome.error;
      return outcome.kind === "settled";
    },
    /** Hands the record back to `previous` while this hold owns it; a record that moved on needs nothing. */
    async handBack(previous: AgentHostSessionRecord): Promise<void> {
      if (!await reconcile() || held.owner === previous.owner) return;
      const outcome = await writeRecord(store, previous, held.owner);
      if (outcome.kind === "settled") held = previous;
      else if (outcome.kind === "uncertain") candidate = previous;
      if (outcome.kind !== "settled" && !conflicted(outcome)) throw outcome.error;
    },
  });
}

export type RecordHold = ReturnType<typeof createRecordHold>;

/**
 * An acquisition whose native resume fails hands the record back to its previous owner, so that owner's cleanup can
 * still remove it; one that leaves native cleanup hands it back once that cleanup succeeds.
 */
export async function returnOnFailure<Value>(hold: RecordHold, previous: AgentHostSessionRecord, resume: () => Promise<Value>,
  issuer?: object): Promise<Value> {
  const handBack = () => hold.handBack(previous);
  try {
    return await resume();
  } catch (error) {
    if (isHostCleanup(error)) {
      throw cleanupError(error.errors, async () => {
        await error.retryCleanup();
        await handBack();
      }, issuer);
    }
    try {
      await handBack();
    } catch (handBackError) {
      throw cleanupError([error, handBackError], handBack, issuer);
    }
    throw error;
  }
}
