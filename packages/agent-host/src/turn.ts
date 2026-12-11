// ------------------------------------------------------------------------------------------------
//                turn.ts - One turn: output reader, application callbacks and its outcome - Dependencies: protocol, runtime
// ------------------------------------------------------------------------------------------------

import type { AgentEvent, AgentTurnId } from "@agen-ai/agent-protocol";
import type { AgentProviderStartTurnInput } from "@agen-ai/agent-runtime";

import { providerFailure, publicFailure } from "./failures.js";
import type { NativeInstance } from "./native/index.js";
import type { NativeSession, NativeTurn, SteeringReceipt } from "./native/contracts.js";
import { createTurnRequests } from "./requests.js";
import type { AgentHostSteeringResult, AgentHostTurnHandlers, AgentHostTurnInput, AgentHostTurnResult } from "./types.js";

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface AgentHostTurnControl {
  readonly turnId: AgentTurnId;
  /** Takes the open request from the application while `action` ends the turn natively; if the action fails, the host cancels it. */
  readonly withdraw: <Value>(action: () => Promise<Value>) => Promise<Value>;
  /** Runs a native operation on the live turn; the turn does not settle before it does. */
  readonly own: <Value>(operation: () => Value | Promise<Value>) => Promise<Value>;
}

export interface DriveAgentHostTurnInput {
  readonly native: NativeInstance;
  readonly session: NativeSession;
  readonly turnId: AgentTurnId;
  readonly input: AgentHostTurnInput;
  readonly handlers: AgentHostTurnHandlers;
  readonly requestTimeoutMs: number | undefined;
  readonly observe: (event: AgentEvent) => void;
  readonly control: (control: AgentHostTurnControl | null) => void;
  /** Aborts when shutdown stops waiting on the application's callbacks; the turn still reads its native output. */
  readonly released: AbortSignal;
}

/** A completed turn keeps its session usable; a broken one ended without its terminal event or closed its session. */
/**
 * A broken turn whose native close failed carries that failure and `remaining`, the join of the work it owns, which the
 * session joins only after its next close: its own once, or, once a shutdown's failed close exposed an owner, that owner's retry.
 */
export type DrivenTurn =
  | Readonly<{ kind: "completed"; result: AgentHostTurnResult; failure?: Readonly<{ error: unknown }> }>
  | Readonly<{ kind: "broken"; error: unknown; closeFailure?: unknown; remaining?: () => Promise<void> }>;

export function agentHostTurnStart(turnId: AgentTurnId, input: AgentHostTurnInput): AgentProviderStartTurnInput {
  if (typeof input === "string") return { turnId, interactionMode: "default", parts: [{ type: "text", text: input }] };
  return {
    turnId,
    interactionMode: input.interactionMode ?? "default",
    parts: input.parts,
    ...(input.output === undefined ? {} : { output: input.output }),
  };
}

/**
 * A steering input's result: `accepted` when the harness confirmed dispatch and the turn still owns the input, `rejected`
 * only when it was refused before any effect, `delivery_uncertain` when it may have one.
 */
export function steeringResult(outcome: SteeringReceipt): AgentHostSteeringResult {
  if (outcome.kind === "dispatched") return Object.freeze({ status: "accepted" });
  if (outcome.kind === "settled") return Object.freeze({ status: "delivered" });
  const error = publicFailure(outcome.error, "The harness did not accept the steering input.");
  return Object.freeze({ status: outcome.kind === "refused" ? "rejected" : "delivery_uncertain", error });
}

/** Waits for an application callback unless shutdown released the turn; a callback that settles later is ignored. */
async function unlessReleased(released: AbortSignal, callback: (() => unknown) | undefined): Promise<void> {
  if (callback === undefined || released.aborted) return;
  const running = Promise.resolve().then(callback);
  let onRelease!: () => void;
  const release = new Promise<void>((resolve) => {
    onRelease = resolve;
    released.addEventListener("abort", onRelease, { once: true });
  });
  try {
    await Promise.race([running, release]);
  } finally {
    released.removeEventListener("abort", onRelease);
    running.catch(() => undefined);
  }
}

// ------------------------------------------------------------------------------------------------
//                Turn Reader
// ------------------------------------------------------------------------------------------------

/**
 * Reads every output in order and awaits `onOutput` and `onEvent` before the next one, so a slow consumer holds the
 * provider. The outcome is chosen only after every native operation the turn owns has settled; it never throws.
 */
export async function driveAgentHostTurn(input: DriveAgentHostTurnInput): Promise<DrivenTurn> {
  let turn: NativeTurn;
  try {
    turn = input.native.beginTurn(input.session, agentHostTurnStart(input.turnId, input.input));
  } catch (error) {
    return { kind: "broken", error };
  }
  const owned = new Set<Promise<unknown>>();
  const own = <Value>(operation: () => Value | Promise<Value>): Promise<Value> => {
    const running = Promise.resolve().then(operation);
    owned.add(running);
    void running.then(() => owned.delete(running), () => owned.delete(running));
    return running;
  };
  const requests = createTurnRequests({ turn, native: input.native, session: input.session, turnId: input.turnId,
    onRequest: input.handlers.onRequest, requestTimeoutMs: input.requestTimeoutMs, own });
  input.control({ turnId: input.turnId, withdraw: requests.withdraw, own });
  const { onOutput, onEvent } = input.handlers;
  let terminal: Extract<AgentEvent, { type: "turn.completed" }> | undefined;
  let thrown: Readonly<{ error: unknown }> | undefined;
  try {
    for (;;) {
      const next = await turn.next();
      if (next.done) break;
      const output = next.value;
      const event = output.kind === "event" ? output.event : undefined;
      if (event !== undefined) {
        input.observe(event);
        if (event.type === "request.opened") requests.opened(event.payload.request);
        if (event.type === "request.unavailable") requests.unavailable(event.payload.requestId);
        if (event.type === "turn.completed") {
          terminal = event;
          requests.ended(true);
        }
      }
      await unlessReleased(input.released, onOutput && (() => onOutput(output)));
      if (event !== undefined) await unlessReleased(input.released, onEvent && (() => onEvent(event)));
    }
  } catch (error) {
    thrown = { error };
  }
  input.control(null);
  requests.ended(terminal !== undefined);
  const joinOwned = async () => { while (owned.size > 0) await Promise.allSettled([...owned]); };
  const stopped = thrown === undefined ? undefined : await turn.stop();
  if (stopped !== undefined && stopped.kind !== "settled") {
    return { kind: "broken", error: requests.unsettled()?.error ?? thrown!.error, closeFailure: stopped.error, remaining: joinOwned };
  }
  await joinOwned();

  const unsettled = requests.unsettled();
  if (thrown !== undefined || terminal === undefined || unsettled?.closed === true) {
    return { kind: "broken", error: unsettled?.error ?? thrown?.error ?? providerFailure(undefined, "The provider ended the turn without completing it.") };
  }
  const result: AgentHostTurnResult = Object.freeze({
    turnId: input.turnId,
    outcome: terminal.payload.outcome,
    ...(terminal.payload.reason === undefined ? {} : { reason: terminal.payload.reason }),
    structuredOutput: terminal.payload.structuredOutput,
  });
  const failure = unsettled === undefined ? requests.failure() : { error: unsettled.error };
  return failure === undefined ? { kind: "completed", result } : { kind: "completed", result, failure };
}
