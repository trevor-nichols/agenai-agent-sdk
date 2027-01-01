// ------------------------------------------------------------------------------------------------
//                session.ts - Host session lifecycle machine and its handle - Dependencies: protocol, runtime
// ------------------------------------------------------------------------------------------------

import { parseAgentSessionId, parseAgentTurnId, type AgentEvent, type AgentProviderHistoryAnchor } from "@agen-ai/agent-protocol";

import { AgentHostCleanupError, cleanupError, hostCode, hostError, isHostCleanup } from "./errors.js";
import { streamTurn } from "./eventChannel.js";
import type { RegisteredSession } from "./ids.js";
import { startHostTimer } from "./limits.js";
import { assertHostSessionResumable, closeLiveSession, openBranchThrough, resumeAgentHostLiveSession, type AgentHostSessionContext, type LiveSession } from "./opening.js";
import { supersededError, type RecordHold } from "./records.js";
import { createSerialQueue } from "./serial.js";
import { agentHostTurnStart, driveAgentHostTurn, steeringResult, type AgentHostTurnControl } from "./turn.js";
import type { AgentHostSession, AgentHostSteeringResult, AgentHostTurnHandlers, AgentHostTurnInput, AgentHostTurnResult } from "./types.js";
import { createAgentHostUsageLedger } from "./usage.js";

// ------------------------------------------------------------------------------------------------
//                Lifecycle States
// ------------------------------------------------------------------------------------------------

/** `closed` remembers whether disposal kept its record, so a later close still deletes it. */
type Settled = Readonly<{ kind: "parked" }> | Readonly<{ kind: "closed"; record: "kept" | "deleted" }>;
interface Failed {
  readonly kind: "failed";
  readonly remaining: () => Promise<void>;
  readonly after: Settled;
  readonly cleanup: AgentHostCleanupError;
}

/**
 * `running`, `parking`, `resuming` and `closing` exist only inside a queue entry, so no two native operations on one
 * session overlap. A live session's slot is released only when its native close settles.
 */
type State =
  | Readonly<{ kind: "open" | "running"; live: LiveSession }>
  | Readonly<{ kind: "parking" | "resuming" | "closing" }>
  | Settled
  | Failed;

const PARKED: Settled = Object.freeze({ kind: "parked" });
const DELETED: Settled = Object.freeze({ kind: "closed", record: "deleted" });
const isSuperseded = (error: unknown) => hostCode(error) === "agent_host_session_superseded";

export function createAgentHostSession(context: AgentHostSessionContext, hold: RecordHold, initial: LiveSession): RegisteredSession {
  const queue = createSerialQueue();
  const { native } = context;
  const capabilities = native.capabilities;
  /** The record's fixed fields; its owner lives in the hold, which a parked handle claims again under a fresh owner. */
  const record = hold.record();
  const usage = createAgentHostUsageLedger(capabilities, parseAgentSessionId(record.sessionId));
  const anchors = new Map<string, AgentProviderHistoryAnchor>();
  const turnIds = new Set<string>();
  let state: State = { kind: "open", live: initial };
  let shutdown: Readonly<{ deleteRecord: boolean }> | null = null;
  let reserved = false;
  let control: AgentHostTurnControl | null = null;
  /** The latest turn's whole entry, its session's close included: an interruption that comes once its reader stopped joins it. */
  let ending: Promise<unknown> = Promise.resolve();
  /** Stops the running turn from waiting on the application's callbacks and stream consumer. */
  let releaseTurn = () => {};
  let cancelIdle = () => {};

  const closedError = () => hostError("agent_host_session_closed", `Session ${record.sessionId} is closed.`);
  const settleTo = (after: Settled) => {
    state = after;
    if (after.kind === "closed") context.forget(record.sessionId, registered);
  };
  /** Each failure's one recovery, which all its owners observe; one that fails is forgotten, so the next retry starts anew. */
  const recoveries = new WeakMap<Failed, Promise<void>>();
  const finish = async (failed: Failed | null) => {
    if (failed !== null && state === failed) settleTo(await failed.remaining().then(() => failed.after));
    if (shutdown !== null) await closeEntry(state.kind === "failed" ? state : null);
  };
  /**
   * A requested close or disposal closes a running turn natively, then finishes the held failure and closes. Otherwise a
   * failure's owners share its one recovery and, once it settled, resolve at once: none waits behind a later turn.
   */
  const retryFor = (owned: Failed) => (): Promise<void> => {
    if (shutdown !== null) return queue.recover(stopRunningTurn, () => finish(state.kind === "failed" ? state : null));
    if (state !== owned) return Promise.resolve();
    const running = recoveries.get(owned);
    if (running !== undefined) return running;
    const recovery = queue.recover(async () => {}, () => finish(owned));
    recoveries.set(owned, recovery);
    recovery.catch(() => { if (recoveries.get(owned) === recovery) recoveries.delete(owned); });
    return recovery;
  };
  /** Holds unfinished cleanup in the machine; each of its cleanup owners retries it through this queue. */
  const fail = (errors: readonly unknown[], remaining: () => Promise<void>, after: Settled): Failed => {
    const failed: Failed = { kind: "failed", remaining, after, cleanup: cleanupError(errors, () => retryFor(failed)()) };
    state = failed;
    return failed;
  };
  const step = async (work: () => Promise<void>, after: Settled) => {
    await work().catch((error: unknown) => { throw fail([error], work, after).cleanup; });
    settleTo(after);
  };
  const idleAround = <Value>(task: () => Promise<Value>) => async (): Promise<Value> => {
    cancelIdle();
    try { return await task(); } finally { armIdle(); }
  };
  const entry = <Value>(task: () => Promise<Value>): Promise<Value> => queue.run(idleAround(task));
  const armIdle = () => {
    cancelIdle();
    if (context.idleTtlMs === undefined || state.kind !== "open" || reserved || shutdown !== null) return;
    cancelIdle = startHostTimer(context.idleTtlMs, () => { void entry(park).catch(() => undefined); }, { idle: true });
  };

  // ------------------------------------------------------------------------------------------------
  //                Entries
  // ------------------------------------------------------------------------------------------------

  const park = async () => {
    if (state.kind !== "open" || reserved || shutdown !== null) return;
    const live = state.live;
    state = { kind: "parking" };
    await step(() => closeLiveSession(native, live, "idle"), PARKED);
  };
  const enterTurn = async (): Promise<LiveSession> => {
    if (state.kind === "failed") throw state.cleanup;
    if (shutdown !== null || state.kind === "closed") throw closedError();
    if (state.kind === "parked") {
      assertHostSessionResumable(record);
      state = { kind: "resuming" };
      let live: LiveSession;
      try {
        await hold.claim();
        await hold.confirm();
        live = await resumeAgentHostLiveSession(context, hold.record());
      } catch (error) {
        if (isHostCleanup(error)) throw fail(error.errors, error.retryCleanup, PARKED).cleanup;
        if (isSuperseded(error)) settleTo({ kind: "closed", record: "kept" });
        else state = PARKED;
        throw error;
      }
      /** A resumption that finished during an unsettled sign-out rolls back like an opening; the handle stays parked on its record. */
      const refusal = shutdown === null ? context.installRefusal() : undefined;
      if (refusal !== undefined) {
        await step(() => closeLiveSession(native, live, "error", "opening"), PARKED);
        throw refusal;
      }
      native.installed(live.session);
      state = { kind: "open", live };
      if (shutdown !== null) throw closedError();
    }
    if (state.kind !== "open") throw new TypeError(`Session ${record.sessionId} cannot start a turn while ${state.kind}.`);
    const live = state.live;
    state = { kind: "running", live };
    return live;
  };
  const turnEntry = async (input: AgentHostTurnInput, handlers: AgentHostTurnHandlers): Promise<AgentHostTurnResult> => {
    const release = new AbortController();
    releaseTurn = () => release.abort();
    try {
      if (record.resumable === false && typeof input !== "string") {
        if (Reflect.has(input, "output")) throw hostError("agent_host_configuration_invalid", "A turn cannot override session-scoped output.");
        input = { parts: input.parts, interactionMode: input.interactionMode ?? "default" };
      }
      const live = await enterTurn();
      const turnId = parseAgentTurnId(`turn:${globalThis.crypto.randomUUID()}`);
      turnIds.add(turnId);
      const driven = await driveAgentHostTurn({ native, session: live.session, turnId, input, handlers,
        requestTimeoutMs: context.requestTimeoutMs, observe, released: release.signal, control: (next) => {
          control = next;
          if (next !== null && shutdown !== null) void stopRunningTurn().catch(() => undefined);
        } });
      if (driven.kind === "completed") {
        if (!native.fenced(live.session) && native.isOpen(live.session)) state = { kind: "open", live };
        else {
          state = { kind: "closing" };
          const close = () => closeLiveSession(native, live, "error");
          const failedClose = native.failedClose(live.session);
          if (failedClose !== undefined) throw fail([failedClose], close, PARKED).cleanup;
          await step(close, PARKED);
        }
        if (driven.failure !== undefined) throw driven.failure.error;
        return driven.result;
      }
      const ended = hostCode(driven.error) === "agent_host_provider_failed";
      const error = shutdown !== null && ended ? closedError() : driven.error;
      state = { kind: "closing" };
      const closing = async () => { await closeLiveSession(native, live, "error"); await driven.remaining?.(); };
      /** After a failed close the host dispatched, or the runtime's beside a requested close, only an owner's retry closes again. */
      const failedClose = native.failedClose(live.session) ?? (shutdown !== null ? driven.closeFailure : undefined);
      if (failedClose !== undefined) throw cleanupError([error, failedClose], retryFor(fail([failedClose], closing, PARKED)));
      await closing().catch((cleanup: unknown) => { throw cleanupError([error, cleanup], retryFor(fail([cleanup], closing, PARKED))); });
      settleTo(PARKED);
      throw error;
    } finally {
      reserved = false;
      control = null;
      releaseTurn = () => {};
    }
  };
  /** Settles the close itself: deleted, or kept with the conflict that shows another acquisition holds the record. */
  const releaseOwned = async () => {
    if (await hold.release()) return settleTo(DELETED);
    settleTo({ kind: "closed", record: "kept" });
    throw supersededError(record.sessionId);
  };
  /**
   * Reads the merged close intent when it decides, so a close requested during disposal still deletes the record. Every
   * close that deletes retries the owner-conditioned delete: only its conflict, the evidence that another acquisition
   * holds the record, rejects as superseded, and a record handed back to this owner is deleted. A request retries only a
   * failure that existed when it was made; one that appeared after it rejects with that failure's owner, whose retry acts.
   */
  const closeEntry = async (authorized: Failed | null) => {
    for (;;) {
      const current = state;
      const deleteRecord = shutdown?.deleteRecord ?? false;
      if (current.kind === "closed" && !(deleteRecord && current.record === "kept")) return;
      if (current.kind === "failed") {
        if (current !== authorized) throw current.cleanup;
        try { await current.remaining(); } catch (error) { throw isSuperseded(error) ? error : cleanupError([error], retryFor(current)); }
        settleTo(current.after);
      } else if (current.kind === "open") {
        state = { kind: "closing" };
        await step(() => closeLiveSession(native, current.live, "shutdown"), PARKED);
      } else if (current.kind === "parked" || current.kind === "closed") {
        if (!deleteRecord) return settleTo({ kind: "closed", record: "kept" });
        state = { kind: "closing" };
        try { await releaseOwned(); } catch (error) { throw isSuperseded(error) ? error : fail([error], releaseOwned, DELETED).cleanup; }
      } else throw new TypeError(`Session ${record.sessionId} cannot close while ${current.kind}.`);
    }
  };

  // ------------------------------------------------------------------------------------------------
  //                Handle
  // ------------------------------------------------------------------------------------------------

  const observe = (event: AgentEvent) => {
    if (event.type === "usage.observed") usage.observe(event);
    if (event.turnId !== undefined && event.providerRefs?.historyAnchor !== undefined) anchors.set(event.turnId, event.providerRefs.historyAnchor);
  };
  /**
   * Shutdown closes a running turn natively with authority of its own, before the queue and the turn in it are joined; a
   * failed close rejects at once with a cleanup owner whose retry dispatches the next close before that join.
   */
  const stopRunningTurn = (): Promise<unknown> => {
    if (state.kind !== "running") return Promise.resolve();
    const { live } = state;
    const close = () => closeLiveSession(native, live, "shutdown");
    return control === null ? close() : control.withdraw(close);
  };
  /** `authorized` is the failure this request may retry: only one that existed when it was made. */
  const requestShutdown = (deleteRecord: boolean, authorized = state.kind === "failed" ? state : null): Promise<void> => queue.recover(() => {
    shutdown = { deleteRecord: deleteRecord || (shutdown?.deleteRecord ?? false) };
    cancelIdle();
    releaseTurn();
    return stopRunningTurn().catch((error: unknown) => { throw cleanupError([error], () => requestShutdown(deleteRecord)); });
  }, idleAround(() => closeEntry(authorized)));
  const reserveTurn = () => {
    if (shutdown !== null || state.kind === "closed") throw closedError();
    if (reserved) throw hostError("agent_host_turn_active", `Session ${record.sessionId} is already running a turn.`);
    reserved = true;
  };
  const requireTurn = (): AgentHostTurnControl & { live: LiveSession } => {
    if (state.kind !== "running" || control === null) throw new TypeError(`Session ${record.sessionId} is not running a turn.`);
    return { ...control, live: state.live };
  };

  const handle: AgentHostSession = Object.freeze({
    sessionId: record.sessionId,
    async run(input: AgentHostTurnInput, handlers: AgentHostTurnHandlers = {}) {
      reserveTurn();
      return ending = entry(() => turnEntry(input, handlers));
    },
    stream(input: AgentHostTurnInput, handlers: Omit<AgentHostTurnHandlers, "onEvent"> = {}): AsyncIterable<AgentEvent> {
      return streamTurn(reserveTurn, (onEvent) => ending = entry(() => turnEntry(input, { ...handlers, onEvent })));
    },
    /** Resolves once the harness confirmed the interruption or the turn ended natively; an unconfirmed one is bounded by the interruption limit. */
    async interrupt() {
      if (control === null && (state.kind === "running" || state.kind === "closing")) await ending.catch((error: unknown) => { if (isHostCleanup(error)) throw error; });
      if (state.kind === "failed") throw state.cleanup;
      if (state.kind !== "running" || control === null) return;
      const { turnId, withdraw, live } = requireTurn();
      /** A requested close or an ending in flight is the turn's ending: the interruption joins it whatever the provider can do. */
      if (!live.session.interrupts && shutdown === null && !native.ending(live.session)) throw new TypeError(`Instance ${record.instanceId} cannot interrupt a turn.`);
      await withdraw(async () => {
        const ended = await native.endTurn(live.session, turnId, "interrupt", context.interruptTimeoutMs);
        if (ended.kind !== "settled") throw ended.error;
      });
    },
    ...(record.resumable === false || capabilities.turns.steer.kind !== "supported" ? {} : {
      async steer(input: AgentHostTurnInput): Promise<AgentHostSteeringResult> {
        const { turnId, own, live } = requireTurn();
        if (!live.session.steers) throw new TypeError(`Instance ${record.instanceId} cannot steer a turn.`);
        return steeringResult(await own(() => native.steer(live.session, turnId, agentHostTurnStart(turnId, input).parts)));
      },
    }),
    ...(record.resumable === false || capabilities.sessions.branch.kind !== "through_turn" ? {} : {
      async branch(input: Readonly<{ throughTurnId: string; sessionId?: string }>) {
        if (shutdown !== null || state.kind === "closed") throw closedError();
        if (!turnIds.has(input.throughTurnId)) throw new TypeError(`Session ${record.sessionId} did not run turn ${input.throughTurnId}.`);
        return openBranchThrough(context, record, anchors.get(input.throughTurnId), input);
      },
    }),
    usage: () => usage.summary(),
    close: () => requestShutdown(true),
  });

  /** The one reuse decision: the handle is open on a live native session, or parked, and the ledger holds no work or fence for its id. */
  const registered: RegisteredSession = Object.freeze({
    handle,
    reusable: () => shutdown === null && native.ledger.quiet(record.sessionId)
      && (state.kind === "parked" || (state.kind === "open" && native.isOpen(state.live.session))),
    assertOpenable: () => {
      context.assertOpenable();
      assertHostSessionResumable(record);
    },
    shutdown: () => requestShutdown(record.resumable === false),
  });
  armIdle();
  return registered;
}
