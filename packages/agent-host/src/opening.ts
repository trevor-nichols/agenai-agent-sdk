// ------------------------------------------------------------------------------------------------
//                opening.ts - Opening and resuming provider sessions for the host - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import { parseAgentSessionId, parseAgentTurnId, type AgentProviderHistoryAnchor, type AgentSessionBranchSource } from "@agen-ai/agent-protocol";

import { cleanupError, hostError, isHostCleanup } from "./errors.js";
import type { RegisteredSession } from "./ids.js";
import type { AgentHostCapacity } from "./limits.js";
import type { NativeInstance } from "./native/index.js";
import type { NativeSession } from "./native/contracts.js";
import type { Outcome } from "./outcome.js";
import { createRecordHold, isConflict, newRecordOwner, releaseRecord, writeRecord, type RecordHold } from "./records.js";
import type { AgentHostSession, AgentHostSessionRecord, AgentSessionStore } from "./types.js";

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface AgentHostSessionContext {
  readonly native: NativeInstance;
  readonly store: AgentSessionStore;
  readonly capacity: AgentHostCapacity;
  readonly idleTtlMs: number | undefined;
  readonly requestTimeoutMs: number | undefined;
  /** How long an interruption the harness has not confirmed waits before the session is closed natively. */
  readonly interruptTimeoutMs: number;
  /** Throws when the host is disposed or a login is changing this instance's sign-in. */
  readonly assertOpenable: () => void;
  /** Throws while a login is changing this instance's sign-in; checked in the tick a native opening starts. */
  readonly admitNative: () => void;
  /** Why a session whose native opening just finished must not install: disposal began, or a sign-out is unsettled. */
  readonly installRefusal: () => unknown;
  readonly forget: (sessionId: string, session: RegisteredSession) => void;
  /** The opening this context serves, under which it issues the cleanup owner the opening leaves. */
  readonly issuer?: object;
  readonly openBranch: (input: Readonly<{
    source: AgentSessionBranchSource;
    sessionId: string;
    workingDirectory: string;
    configuration: AgentHostSessionRecord["configuration"];
  }>) => Promise<AgentHostSession>;
}

export interface LiveSession {
  readonly session: NativeSession;
  /** Returns the live-session slot; called only after the native session has closed. */
  readonly release: () => void;
}

export type OpeningKind = "create" | "resume" | "branch";

// ------------------------------------------------------------------------------------------------
//                Native Opening
// ------------------------------------------------------------------------------------------------

/** A failed opening whose native cleanup remains keeps its slot until that cleanup succeeds. */
async function opened(context: AgentHostSessionContext, how: OpeningKind, openingInput: Readonly<{ sessionId: string }>,
  release: () => void): Promise<LiveSession> {
  try {
    return { session: await context.native.openSession(how, openingInput, context.admitNative, release), release };
  } catch (error) {
    if (isHostCleanup(error)) {
      throw cleanupError(error.errors, async () => {
        await error.retryCleanup();
        release();
      });
    }
    release();
    throw error;
  }
}

/** Combines a failure with the cleanup it left, so one owner retries everything that remains. */
async function withCleanup(error: unknown, cleanup: () => Promise<void>, issuer: object | undefined): Promise<never> {
  const prior = isHostCleanup(error) ? error : undefined;
  try {
    await cleanup();
  } catch (cleanupFailure) {
    throw cleanupError([...(prior?.errors ?? [error]), cleanupFailure], async () => {
      await prior?.retryCleanup();
      await cleanup();
    }, issuer);
  }
  throw error;
}

/** A close that does not settle keeps the session fenced and its slot held; `opening` marks one the host never installed. */
export async function closeLiveSession(native: NativeInstance, live: LiveSession, reason: "idle" | "shutdown" | "error",
  owner: "session" | "opening" = "session"): Promise<void> {
  const outcome = await native.closeSession(live.session, reason, owner);
  if (outcome.kind !== "settled") throw outcome.error;
  live.release();
}

/** Opens a branch of `record` through one of its turns, anchored where the provider reported that turn's history. */
export function openBranchThrough(context: AgentHostSessionContext, record: AgentHostSessionRecord,
  anchor: AgentProviderHistoryAnchor | undefined, input: Readonly<{ throughTurnId: string; sessionId?: string }>): Promise<AgentHostSession> {
  const historyAnchor = anchor ?? record.binding.historyAnchor;
  if (historyAnchor === undefined) throw new TypeError(`The provider reported no history anchor for turn ${input.throughTurnId}.`);
  return context.openBranch({
    source: { sessionId: parseAgentSessionId(record.sessionId), binding: record.binding,
      throughTurn: { turnId: parseAgentTurnId(input.throughTurnId), historyAnchor } },
    sessionId: input.sessionId ?? `session:${globalThis.crypto.randomUUID()}`,
    workingDirectory: record.workingDirectory,
    configuration: record.configuration,
  });
}

/** A native session-scoped schema is deliberately absent from the record. Never claim it for a plain resume. */
export function assertHostSessionResumable(record: AgentHostSessionRecord): void {
  if (record.resumable === false) {
    throw hostError("agent_host_session_expired", `Session ${record.sessionId} has session-scoped output and cannot resume.`);
  }
}

/** Reopens a stored session through the provider's own resumption. */
export async function resumeAgentHostLiveSession(context: AgentHostSessionContext, record: AgentHostSessionRecord): Promise<LiveSession> {
  if (!context.native.resumes) {
    throw hostError("agent_host_session_expired", `Instance ${record.instanceId} cannot resume session ${record.sessionId}.`);
  }
  context.admitNative();
  const release = context.capacity.reserve(record.instanceId);
  const openingInput = {
    sessionId: parseAgentSessionId(record.sessionId),
    workingDirectory: record.workingDirectory,
    configuration: record.configuration,
    binding: record.binding,
  };
  return opened(context, "resume", openingInput, release);
}

/** Deletes a record this opening wrote, conditional on its owner, whatever its save reported. */
async function releaseWritten(store: AgentSessionStore, record: AgentHostSessionRecord): Promise<void> {
  const outcome = await releaseRecord(store, record);
  if (outcome.kind === "uncertain") throw outcome.error;
}

/** Closes a live session no caller will own and then, for a new session, removes the record it saved if it still holds it. */
export async function discardAgentHostLiveSession(
  context: AgentHostSessionContext,
  live: LiveSession,
  error: unknown,
  record?: AgentHostSessionRecord,
  handBack?: () => Promise<void>,
): Promise<never> {
  let closed = false;
  return withCleanup(error, async () => {
    if (!closed) await closeLiveSession(context.native, live, "error", "opening");
    closed = true;
    if (record !== undefined) await releaseWritten(context.store, record);
    await handBack?.();
  }, context.issuer);
}

/** Opens a new provider session under an unused id and saves its record when the provider reports its binding. */
export async function openAgentHostLiveSession(
  context: AgentHostSessionContext,
  input: Readonly<{
    record: Omit<AgentHostSessionRecord, "binding" | "owner" | "createdAt" | "updatedAt">;
    how: Exclude<OpeningKind, "resume">;
    opening: (onBindingCreated: (binding: AgentHostSessionRecord["binding"]) => void) => Readonly<{ sessionId: string }>;
  }>,
): Promise<{ live: LiveSession; hold: RecordHold }> {
  const { sessionId } = input.record;
  context.admitNative();
  if (await context.store.load(sessionId) !== null) {
    throw hostError("agent_host_session_exists", `Session ${sessionId} already has a stored record; resume it instead.`);
  }
  const release = context.capacity.reserve(input.record.instanceId);
  const owner = newRecordOwner();
  let record: AgentHostSessionRecord | undefined;
  let saving: Promise<Outcome> | undefined;
  const openingInput = input.opening((binding) => {
    const now = new Date().toISOString();
    record = Object.freeze({ ...input.record, binding, owner, createdAt: now, updatedAt: now });
    saving = writeRecord(context.store, record, null);
  });
  /** The save may have committed whatever it reported, so the rollback joins it and deletes conditionally on this owner. */
  const rollback = async () => {
    if (record === undefined || saving === undefined) return;
    await saving;
    await releaseWritten(context.store, record);
  };
  let live: LiveSession;
  try {
    live = await opened(context, input.how, openingInput, release);
  } catch (error) {
    if (!isHostCleanup(error)) return withCleanup(error, rollback, context.issuer);
    // The retry owner exists from the moment the native fence does; its retry joins a save still pending before rolling back.
    throw cleanupError(error.errors, async () => {
      await error.retryCleanup();
      await rollback();
    }, context.issuer);
  }
  if (record === undefined || saving === undefined) {
    return discardAgentHostLiveSession(context, live, new TypeError("The provider opened a session without reporting its binding."));
  }
  const saved = await saving;
  if (saved.kind !== "settled") {
    const exists = saved.kind === "refused" && isConflict(saved.error);
    return discardAgentHostLiveSession(context, live, exists
      ? hostError("agent_host_session_exists", `Session ${sessionId} already has a stored record; resume it instead.`) : saved.error, record);
  }
  return { live, hold: createRecordHold(context.store, record) };
}
