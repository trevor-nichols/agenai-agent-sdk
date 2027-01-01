// ------------------------------------------------------------------------------------------------
//                ids.ts - Host session id registry and its fences - Dependencies: host errors
// ------------------------------------------------------------------------------------------------

import { AgentHostCleanupError, cleanupError, hostError, issuedBy } from "./errors.js";
import type { AgentHostSession } from "./types.js";

export interface RegisteredSession {
  readonly handle: AgentHostSession;
  /** Whether the session may be handed out again: not closing, closed or holding unsettled cleanup. */
  readonly reusable: () => boolean;
  readonly assertOpenable: () => void;
  /** Closes the native session for host disposal and keeps only resumable records. */
  readonly shutdown: () => Promise<void>;
}

/**
 * An opening's installation: `install` runs in the tick its native work finished and returns the refusal instead once
 * disposal began or a sign-out runs. `open` receives the opening's issuer, under which it issues the cleanup owner it leaves.
 */
export interface SessionOpening<Opened> {
  readonly open: (issuer: object) => Promise<Opened>;
  readonly install: (opened: Opened) => RegisteredSession | Readonly<{ refused: unknown }>;
  /** Closes what an opening the host will not install left live, then rejects with `refusal`, or with its cleanup owner. */
  readonly discard: (opened: Opened, refusal: unknown) => Promise<never>;
}

type Owner =
  | Readonly<{ kind: "opening"; settled: Promise<void> }>
  | Readonly<{ kind: "session"; session: RegisteredSession }>
  | Readonly<{ kind: "fenced"; cleanup: AgentHostCleanupError }>;

const unsettled = (sessionId: string) => hostError("agent_host_session_unsettled",
  `An opening, rollback or cleanup for session ${sessionId} has not settled.`);

/** Each id has at most one owner: an opening, a live session, or a cleanup owner the application must retry. */
export function createSessionIds() {
  const owners = new Map<string, Owner>();
  const fenceListeners = new Set<(cleanup: AgentHostCleanupError) => void>();
  return Object.freeze({
    /** The id's registered session, `null` when free; an unsettled owner refuses the id. */
    claim(sessionId: string): RegisteredSession | null {
      const owner = owners.get(sessionId);
      if (owner === undefined) return null;
      if (owner.kind !== "session" || !owner.session.reusable()) throw unsettled(sessionId);
      return owner.session;
    },
    /**
     * Opens under the id's fence; a cleanup owner this opening issued keeps the fence until its retry succeeds. Every other
     * exit, whatever the opening threw, frees the id: a cleanup owner from anywhere else never fences it.
     */
    async open<Opened>(sessionId: string, opening: SessionOpening<Opened>): Promise<RegisteredSession> {
      if (owners.has(sessionId)) throw unsettled(sessionId);
      let settle!: () => void;
      const entry: Owner = { kind: "opening", settled: new Promise<void>((resolve) => { settle = resolve; }) };
      const issuer = {};
      owners.set(sessionId, entry);
      try {
        const opened = await opening.open(issuer);
        const session = opening.install(opened);
        if ("refused" in session) return await opening.discard(opened, session.refused);
        owners.set(sessionId, { kind: "session", session });
        return session;
      } catch (error) {
        if (!issuedBy(error, issuer)) throw error;
        const cleanup = cleanupError(error.errors, async () => {
          await error.retryCleanup();
          if (owners.get(sessionId) === fence) owners.delete(sessionId);
        });
        const fence: Owner = { kind: "fenced", cleanup };
        owners.set(sessionId, fence);
        for (const listener of [...fenceListeners]) listener(cleanup);
        throw cleanup;
      } finally {
        if (owners.get(sessionId) === entry) owners.delete(sessionId);
        settle();
      }
    },
    forget(sessionId: string, session: RegisteredSession) {
      const owner = owners.get(sessionId);
      if (owner?.kind === "session" && owner.session === session) owners.delete(sessionId);
    },
    /** Reports each cleanup owner an opening leaves, in the tick it is fenced. */
    onFence(listener: (cleanup: AgentHostCleanupError) => void): () => void {
      fenceListeners.add(listener);
      return () => fenceListeners.delete(listener);
    },
    /** Settles when the id's opening in flight has installed or fenced; `undefined` when none is in flight. */
    opening: (sessionId: string) => {
      const owner = owners.get(sessionId);
      return owner?.kind === "opening" ? owner.settled : undefined;
    },
    /** Whether a cleanup owner holds the id; only its own retry changes the id's native work. */
    isFenced: (sessionId: string) => owners.get(sessionId)?.kind === "fenced",
    openings: () => [...owners.values()].flatMap((owner) => owner.kind === "opening" ? [owner.settled] : []),
    sessions: () => [...owners.values()].flatMap((owner) => owner.kind === "session" ? [owner.session] : []),
    fenced: () => [...owners.values()].flatMap((owner) => owner.kind === "fenced" ? [owner.cleanup] : []),
  });
}

export type SessionIds = ReturnType<typeof createSessionIds>;
