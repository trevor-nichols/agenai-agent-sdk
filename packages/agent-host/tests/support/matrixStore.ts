// ------------------------------------------------------------------------------------------------
//                matrixStore.ts - The in-memory session store with one call under a scripted outcome
// ------------------------------------------------------------------------------------------------

import { AgentSessionStoreConflictError, createInMemoryAgentSessionStore, type AgentSessionStore } from "../../src/index.js";
import { hostile, nested, type Cell, type Target } from "./matrixProvider.js";

/** The store's own failure text: a store's inspectable errors pass through the host unchanged, so it carries no provider text. */
export const STORE_FAILURE = "The matrix store failed.";

/**
 * Once armed, the first call of the target store operation ends under `cell`, before any effect: a conflict refusal, the
 * store's own error, or a value whose inspection throws; a `record` target's first load resolves with such a value
 * instead. Every other call is the in-memory store's.
 */
export function createMatrixStore(target: Target, cell: Cell) {
  const inner = createInMemoryAgentSessionStore();
  let armed = false;
  let scripted = false;
  const outcome = async (name: Target, sessionId: string): Promise<void> => {
    if (!armed || scripted || name !== target) return;
    scripted = true;
    if (cell === "settled") return;
    if (cell === "refused") throw new AgentSessionStoreConflictError(sessionId);
    if (cell === "hostile") throw hostile(STORE_FAILURE);
    if (cell === "nested") throw nested(STORE_FAILURE);
    throw new Error(STORE_FAILURE);
  };
  const store: AgentSessionStore = {
    async load(sessionId) {
      await outcome("load", sessionId);
      const stored = await inner.load(sessionId);
      if (!armed || scripted || target !== "record" || stored === null) return stored;
      scripted = true;
      return cell === "hostile" ? hostile(STORE_FAILURE) as never : cell === "nested" ? { ...stored, get owner(): never { throw nested(STORE_FAILURE); } } : stored;
    },
    async save(record, expectedOwner) {
      await outcome("save", record.sessionId);
      return inner.save(record, expectedOwner);
    },
    async delete(sessionId, owner) {
      await outcome("delete", sessionId);
      return inner.delete(sessionId, owner);
    },
  };
  return { store, arm: () => { armed = true; } };
}
