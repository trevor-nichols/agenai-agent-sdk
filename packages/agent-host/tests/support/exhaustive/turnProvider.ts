// ------------------------------------------------------------------------------------------------
//                turnProvider.ts - A contract-keeping session harness whose every native turn step waits on a latch
// ------------------------------------------------------------------------------------------------

import {
  parseAgentApprovalOptionId,
  parseAgentItemId,
  parseAgentRequestId,
  type AgentError,
  type AgentRequest,
  type AgentTurnId,
} from "@agen-ai/agent-protocol";
import {
  AGENT_CLEANUP_DEADLINE_MS,
  createAgentEventOutput,
  createAgentProviderSessionCleanupError,
  type AgentProviderAdapter,
  type AgentProviderOutput,
  type AgentProviderSession,
} from "@agen-ai/agent-runtime";
import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import type { Latches } from "./latches.js";
import { reached } from "./reach.js";

const PROVIDER_KEY = createFakeAgentProvider().capabilities.providerKey;
const FAILED: AgentError = Object.freeze({ category: "provider", code: "scripted_failed", message: "Failed.", recovery: Object.freeze({ kind: "none" }) });

/**
 * Every value each native session operation can return, as the runtime validates it. A pull's `end` finishes the
 * iterator without `turn.completed`; `turn_cleanup` is the iterator's own cleanup, held apart from the session's close.
 */
export const TURN_VALUES = {
  pull: ["request", "complete", "complete_canceled", "end", "throw"],
  turn_cleanup: ["success", "throw"],
  resolve: ["delivered", "rejected_pending", "rejected_unavailable", "delivery_uncertain", "throw"],
  interrupt: ["completed", "canceled", "accepted", "waiting_for_request", "failed", "throw"],
  steer: ["delivered", "accepted", "rejected", "delivery_uncertain", "throw"],
  close: ["succeed", "fail"],
  /** `cleanup`: the opening failed and could not close its native session; only its cleanup's retry closes it. */
  open: ["ok", "fail", "cleanup"],
} as const satisfies Readonly<Record<string, readonly string[]>>;
export type TurnLatch = keyof typeof TURN_VALUES;

/** One native session as the harness holds it. */
export interface NativeSession {
  readonly sessionId: string;
  /** An effect whose delivery is uncertain lives in the session: the runtime fences it, and only a close ends it. */
  uncertain: boolean;
  closed: boolean;
  closeFailed: boolean;
  /** The turn iterator's own cleanup threw. */
  cleanupFailed: boolean;
  closes: number;
  closesInFlight: number;
  /** Native calls of this session the harness has not answered yet. */
  held: number;
  /**
   * A close whose runtime deadline passed while the harness still held a native call of this session: the runtime then
   * reports the close owed, which proves nothing.
   */
  closeOwed: boolean;
  turns: number;
  /** A turn on this session yielded `turn.completed`; its iterator ended in any way; an interruption was confirmed. */
  completed: boolean;
  turnEnded: boolean;
  interrupted: boolean;
  interruptsInFlight: number;
  /** The last interruption receipt the harness returned. */
  interruption?: string;
  steering?: string;
}

export interface TurnHooks {
  /** Each native call in the moment the harness receives it, before the harness's record changes. */
  readonly dispatched: (kind: "open" | "turn" | "resolve" | "interrupt" | "steer" | "close", session?: NativeSession, sessionId?: string) => void;
  /** Whether a turn's iterator cleanup is held apart, and whether each native opening is held. */
  readonly holdCleanup: boolean;
  readonly holdOpen: boolean;
  /** The values each latch offers; every value it can return by default. */
  readonly values?: (kind: TurnLatch) => readonly string[];
  /** A native opening returned to the host, whatever its outcome. */
  readonly returned?: (sessionId: string) => void;
}

const approval = (turnId: AgentTurnId): AgentRequest => ({
  requestKind: "approval", requestId: parseAgentRequestId(`scripted-request:${turnId}`), prompt: "Approve?",
  subject: { kind: "other", title: "Scripted operation", itemId: parseAgentItemId(`scripted-item:${turnId}`) },
  options: [{ optionId: parseAgentApprovalOptionId("approval:allow-once"), label: "Allow once", decision: "approved",
    consequence: { kind: "scoped", persistence: "once", scope: { kind: "exact_action" } } }],
});

export function scriptedSessions(latches: Latches, hooks: TurnHooks) {
  const sessions: NativeSession[] = [];
  const hold = <Kind extends TurnLatch>(kind: Kind, signal?: AbortSignal) =>
    latches.hold(kind, hooks.values?.(kind) ?? TURN_VALUES[kind], signal) as Promise<(typeof TURN_VALUES)[Kind][number]>;
  const scripted = (session: AgentProviderSession, sessionId: string): AgentProviderSession => {
    const native: NativeSession = { sessionId, uncertain: false, closed: false, closeFailed: false, cleanupFailed: false, closes: 0, closesInFlight: 0, held: 0, closeOwed: false, turns: 0,
      completed: false, turnEnded: false, interrupted: false, interruptsInFlight: 0 };
    sessions.push(native);
    const uncertain = () => { native.uncertain = true; };
    const held = <Kind extends TurnLatch>(kind: Kind) => {
      native.held += 1;
      return hold(kind).finally(() => { native.held -= 1; });
    };
    return { ...session,
      startTurn(turnInput) {
        hooks.dispatched("turn", native);
        reached("AgentProviderSession.startTurn");
        native.turns += 1;
        const base = () => ({ protocolVersion: 14 as const, sessionId, turnId: turnInput.turnId, occurredAt: new Date().toISOString() });
        const outputs = (async function* (): AsyncGenerator<AgentProviderOutput> {
          try {
            yield* turn();
          } finally {
            native.turnEnded = true;
            if (hooks.holdCleanup && await held("turn_cleanup") === "throw") {
              native.cleanupFailed = true;
              throw new Error("The scripted turn's cleanup failed.");
            }
          }
        })();
        async function* turn(): AsyncGenerator<AgentProviderOutput> {
          yield createAgentEventOutput({ ...base(), type: "turn.started", payload: { message: "Started." } });
          yield createAgentEventOutput({ ...base(), type: "item.started",
            payload: { itemId: parseAgentItemId(`scripted-item:${turnInput.turnId}`), itemKind: "assistant_message", status: "in_progress" } });
          for (;;) {
            const next = await held("pull");
            if (next === "throw") throw new Error("The scripted turn failed.");
            if (next === "end") return;
            if (next === "request") {
              const request = approval(turnInput.turnId);
              yield createAgentEventOutput({ ...base(), type: "request.opened", payload: { request } });
              yield createAgentEventOutput({ ...base(), type: "turn.state_changed", payload: { state: "waiting_for_request", requestId: request.requestId } });
              continue;
            }
            native.completed = true;
            yield createAgentEventOutput({ ...base(), type: "turn.completed", payload: { structuredOutput: { kind: "not_requested" },
              outcome: next === "complete" ? "completed" : "canceled", reason: "Scripted." } });
            return;
          }
        }
        return { turnId: turnInput.turnId, outputs, async resolveRequest() {
          hooks.dispatched("resolve", native);
          reached("AgentProviderTurnExecution.resolveRequest");
          const value = await held("resolve");
          if (value === "delivery_uncertain" || value === "throw") uncertain();
          if (value === "throw") throw new Error("The scripted resolution failed.");
          if (value === "delivered") return { status: "delivered" };
          if (value === "delivery_uncertain") return { status: "delivery_uncertain", error: FAILED };
          return { status: "rejected", requestState: value === "rejected_pending" ? "pending" : "unavailable", error: FAILED };
        } };
      },
      interruption: session.interruption.kind !== "supported" ? session.interruption : { kind: "supported", async interruptTurn() {
        hooks.dispatched("interrupt", native);
        reached("AgentTurnInterruption.interruptTurn");
        native.interruptsInFlight += 1;
        const value = await held("interrupt").finally(() => { native.interruptsInFlight -= 1; });
        native.interruption = value;
        if (value === "throw") {
          uncertain();
          throw new Error("The scripted interruption failed after dispatch.");
        }
        if (value === "completed" || value === "canceled") native.interrupted = true;
        return value === "failed" ? { status: "failed", error: FAILED } : { status: value };
      } },
      steering: { kind: "supported", async steerTurn() {
        hooks.dispatched("steer", native);
        reached("AgentTurnSteering.steerTurn");
        const value = await held("steer");
        native.steering = value;
        if (value === "delivery_uncertain" || value === "throw") uncertain();
        if (value === "throw") throw new Error("The scripted steer failed after dispatch.");
        if (value === "delivered") return { status: "delivered" };
        if (value === "accepted") return { status: "accepted" };
        return { status: value, error: FAILED };
      } },
      async close(closeInput) {
        hooks.dispatched("close", native);
        reached("AgentProviderSession.close");
        native.closes += 1;
        native.closesInFlight += 1;
        setTimeout(() => { if (native.held > 0) native.closeOwed = true; }, AGENT_CLEANUP_DEADLINE_MS);
        const value = await held("close").finally(() => { native.closesInFlight -= 1; });
        if (value === "fail") {
          native.closeFailed = true;
          throw new Error("The scripted close failed.");
        }
        native.closed = true;
        await session.close(closeInput);
      },
    };
  };
  const opened = async (operation: string, sessionId: string, openingInput: object,
    open: () => AgentProviderSession | PromiseLike<AgentProviderSession>) => {
    hooks.dispatched("open", undefined, sessionId);
    reached(`AgentValidatedProviderAdapter.${operation}`);
    const session = await open();
    const outcome = hooks.holdOpen ? await hold("open") : "ok";
    hooks.returned?.(sessionId);
    if (outcome === "fail") {
      await session.close({ reason: "error" });
      throw new Error("The scripted opening failed.");
    }
    const live = scripted(session, sessionId);
    if (outcome === "cleanup") {
      throw createAgentProviderSessionCleanupError({ providerKey: PROVIDER_KEY, openingInput: openingInput as never,
        errors: [new Error("The scripted opening could not close its session.")], retryCleanup: async () => {
          reached("unknown.retryCleanup");
          await live.close({ reason: "error" });
        } });
    }
    return live;
  };
  /** The adapter with every session it opens, resumes or branches scripted. */
  const wrap = (adapter: AgentProviderAdapter): AgentProviderAdapter => {
    const { resumption, branching } = adapter;
    return { ...adapter,
      createSession: (input) => opened("createSession", input.sessionId, input, () => adapter.createSession(input)),
      ...(resumption.kind !== "supported" ? {} : { resumption: { ...resumption,
        resumeSession: (input) => opened("resumeSession", input.sessionId, input, () => resumption.resumeSession(input)) } }),
      ...(branching.kind !== "through_turn" ? {} : { branching: { ...branching,
        branchSession: (input) => opened("branchSession", input.sessionId, input, () => branching.branchSession(input)) } }),
    };
  };
  return { sessions, wrap };
}
