// ------------------------------------------------------------------------------------------------
//                cleanupAttempts.ts - The one step every cleanup owner enters a cleanup call through, and its deadline - Dependencies: cleanupOutcome
// ------------------------------------------------------------------------------------------------

import type { AgentProviderKey } from "@agen-ai/agent-protocol";

import { agentCleanupOwed, parseAgentCleanupOutcome, type AgentCleanupOutcome } from "./cleanupOutcome.js";
import type { MaybePromise } from "./foundation.js";
import { DEFAULT_AGENT_SESSION_INTERACTION_LIMITS } from "./sessionInteractions/types.js";

/** What every public close and disposal returns by: the session interaction cleanup bound. */
export const AGENT_CLEANUP_DEADLINE_MS = DEFAULT_AGENT_SESSION_INTERACTION_LIMITS.cleanupTimeoutMs;

/** Where a cleanup owner keeps the attempt under way; empty once it settles. */
export interface AgentCleanupAttemptSlot {
  current: Promise<AgentCleanupOutcome> | null;
}

/** One cleanup call, as its owner describes it; the step does all of its timing. */
export interface AgentCleanupEntry {
  /** Checks the input of a call that would start an attempt; a call that joins one is never checked and keeps nothing. */
  readonly validate?: () => void;
  /** This call's deadline from its entry, in milliseconds; by default `AGENT_CLEANUP_DEADLINE_MS`. */
  readonly deadlineMs?: number;
  /** What the call returns at its deadline, a turn after its deadline signal aborted; it may throw. */
  readonly expired: () => AgentCleanupOutcome;
  /** Starts an attempt, given the starting call's deadline signal; null when the cleanup is complete. */
  readonly run: ((deadline: AbortSignal) => MaybePromise<AgentCleanupOutcome>) | null;
  /** The stop and its abort listeners, given this call's deadline signal: they run once the attempt is published. */
  readonly begin?: (deadline: AbortSignal) => void;
}

/**
 * The one step every cleanup owner enters a cleanup call through, in a fixed order. A call while an attempt is under
 * way joins it before anything checks its input. Otherwise `validate` checks it; then the call's deadline is armed (its
 * timer exists before anything else runs), the attempt is published in `slot`, `begin` runs the stop's abort listeners,
 * and `run` starts the attempt's steps, within the call. So a cleanup call a listener or a step makes, whatever its
 * input, joins the attempt, and the time they take counts against the deadline. The call returns the attempt's outcome, or at its deadline `expired()`:
 * the deadline signal aborts first, and the call returns a turn later, so what the deadline itself ends reports first.
 * Work that settles after the deadline is still observed. `begin` runs on every call, and must be idempotent.
 */
export function enterCleanupAttempt(slot: AgentCleanupAttemptSlot, entry: AgentCleanupEntry): Promise<AgentCleanupOutcome> {
  if (!slot.current) {
    try {
      entry.validate?.();
    } catch (error) {
      return Promise.reject(error);
    }
  }
  const deadline = new AbortController();
  const returned = Promise.withResolvers<AgentCleanupOutcome>();
  let settled = false;
  const settle = (outcome: () => AgentCleanupOutcome) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try {
      returned.resolve(outcome());
    } catch (error) {
      returned.reject(error);
    }
  };
  const timer = setTimeout(() => {
    deadline.abort(new DOMException("The cleanup deadline passed.", "TimeoutError"));
    setImmediate(() => settle(entry.expired));
  }, entry.deadlineMs ?? AGENT_CLEANUP_DEADLINE_MS);
  let failStart: ((error: unknown) => void) | undefined;
  let start: (() => void) | undefined;
  if (!slot.current && entry.run) {
    const run = entry.run;
    const started = Promise.withResolvers<AgentCleanupOutcome>();
    const attempt: Promise<AgentCleanupOutcome> = started.promise.finally(() => { if (slot.current === attempt) slot.current = null; });
    slot.current = attempt;
    failStart = started.reject;
    start = () => started.resolve(run(deadline.signal));
  }
  void (slot.current ?? Promise.resolve(undefined)).then(
    (outcome) => settle(() => outcome),
    (error: unknown) => settle(() => { throw error; }),
  );
  try {
    entry.begin?.(deadline.signal);
    start?.();
  } catch (error) {
    if (failStart) failStart(error);
    else settle(() => { throw error; });
  }
  return returned.promise;
}

/**
 * A provider cleanup port called one attempt at a time. A call while an attempt runs joins it; one after an owed or
 * failed attempt starts the next; none follows a completed one. `begin` runs through `enterCleanupAttempt`.
 */
export function createAgentCleanupAttempts(input: Readonly<{
  providerKey: AgentProviderKey;
  run: () => unknown;
  owed: () => readonly string[];
  begin?: () => void;
  settled?: (outcome: AgentCleanupOutcome | "failed") => void;
}>): () => Promise<AgentCleanupOutcome> {
  const slot: AgentCleanupAttemptSlot = { current: null };
  let complete = false;
  return () => enterCleanupAttempt(slot, {
    expired: () => agentCleanupOwed(input.owed()),
    run: complete ? null : () => Promise.resolve().then(input.run).then((value) => {
      const outcome = parseAgentCleanupOutcome(input.providerKey, value);
      complete = outcome === undefined;
      input.settled?.(outcome);
      return outcome;
    }, (error: unknown) => {
      input.settled?.("failed");
      throw error;
    }),
    begin: () => input.begin?.(),
  });
}
