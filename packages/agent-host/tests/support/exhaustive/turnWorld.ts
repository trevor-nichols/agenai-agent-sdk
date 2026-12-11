// ------------------------------------------------------------------------------------------------
//                turnWorld.ts - One turn's world for the exhaustive enumerator, judged by the turn model
// ------------------------------------------------------------------------------------------------

import { mock } from "node:test";

import type { AgentRequest, AgentRequestResolution } from "@agen-ai/agent-protocol";

import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, createAgentHost, type AgentHostSession, type AgentHostTurnResult } from "../../../src/index.js";
import type { World } from "./enumerate.js";
import { applyRelease, createLatches, releases, settle, type Latch } from "./latches.js";
import { FINISH, reached } from "./reach.js";
import { fakeDriver } from "./scriptedDriver.js";
import { checkTurnDispatch, checkTurnResult, type TurnCall } from "./turnModel.js";
import { scriptedSessions } from "./turnProvider.js";

/**
 * A running turn whose application callback holds `turn.started`; the same streamed; the same with its iterator's cleanup
 * held; the same on a provider that cannot interrupt; a turn whose answered request's receipt is held; the same once the
 * turn's iterator has ended, so the host still joins that receipt before it settles the turn; on a provider that cannot
 * interrupt, a turn whose callback holds `request.opened` while that request's answer is still with the harness.
 */
export const TURN_PREFIXES = ["started", "streamed", "cleanup", "uninterruptible", "requesting", "completing", "blocked"] as const;
/** Each deadline far from the others, so each time event passes one more of them. */
export const TURN_LIMITS = { requestTimeoutMs: 1_000, interruptTimeoutMs: 100_000, idleTtlMs: 10_000_000 } as const;
export const TURN_TIMERS = { "request-deadline": TURN_LIMITS.requestTimeoutMs, "interrupt-deadline": TURN_LIMITS.interruptTimeoutMs,
  idle: TURN_LIMITS.idleTtlMs } as const;
export const TURN_COMMANDS = ["interrupt", "steer", "close", "dispose", "retry", "branch", "usage", ...Object.keys(TURN_TIMERS)] as const;
const CONTROLS = ["interrupt", "steer", "close", "dispose"];
/** Two public calls the application makes in one tick, before either reaches the harness. */
export const SAME_TICK = CONTROLS.flatMap((first) => CONTROLS.filter((second) => second !== first).map((second) => `${first}+${second}`));
/** The application's callback, or the stream consumer, holding `turn.started`. */
export const CALLBACK_VALUES = { callback: ["return", "throw"], consumer: ["next", "release"] } as const;

/** Teardowns dispatch at once and settle, or expose their cleanup owner, without waiting for any deadline. */
const TEARDOWNS = ["dispose", "close", "retry"];
/** The calls that give the application's authority to close the session again. */
const AUTHORITY = ["dispose", "close", "retry"];
const TRACE = process.env.AGENT_HOST_ENUMERATION_TRACE === "1";
const SETTLES: Readonly<Record<string, string>> = { resolve: "delivered", interrupt: "completed", close: "succeed", turn_cleanup: "success" };
const approve = async (request: AgentRequest): Promise<AgentRequestResolution> => {
  if (request.requestKind !== "approval") throw new TypeError("Expected the scripted approval.");
  return { requestKind: "approval", requestId: request.requestId, disposition: "selected", optionId: request.options[0]!.optionId };
};

export async function turnWorld(prefix: string): Promise<World> {
  const latches = createLatches();
  const violations: string[] = [];
  /** A failed close's cleanup owner reached the application, and no call with its authority came since. */
  let ownerExposed = false;
  const { sessions, wrap } = scriptedSessions(latches, { holdCleanup: prefix === "cleanup", holdOpen: false,
    dispatched: (kind, session) => violations.push(...checkTurnDispatch(kind, session,
      ownerExposed && !calls.some((call) => AUTHORITY.includes(call.operation) && call.settled === undefined))) });
  const base = createFakeAgentProvider().capabilities;
  const uninterruptible = prefix === "uninterruptible" || prefix === "blocked";
  const { driver, definition } = fakeDriver(!uninterruptible ? undefined : { capabilities: { ...base, turns: { ...base.turns, interrupt: false } } },
    (instance) => ({ ...instance, adapter: wrap(instance.adapter) }));
  const host = await createAgentHost({ drivers: [driver], instances: [definition], limits: TURN_LIMITS });
  const calls: TurnCall[] = [];
  const owners: { readonly owner: AgentHostCleanupError; retried: boolean }[] = [];
  const used = new Set<string>();
  const session: AgentHostSession = await host.openSession({ instanceId: definition.instanceId, cwd: "/workspace/exhaustive" });

  const issue = (operation: string, start: () => Promise<unknown>) => {
    const native = sessions[0]!;
    const call: TurnCall = { operation, ...(operation !== "interrupt" ? {} : { endingBefore: native.closed || native.closesInFlight > 0
      || native.completed || calls.some((each) => each.operation === "close" || each.operation === "dispose"),
    closeFailedBefore: sessions[0]!.closeFailed && !sessions[0]!.closed }) };
    calls.push(call);
    const settled = () => {
      const { ok, error } = call.settled!;
      if (TRACE) process.stdout.write(`${operation} ${ok ? "ok" : String((error as { code?: string }).code ?? error)} ${JSON.stringify(sessions)}\n`);
      violations.push(...checkTurnResult(sessions, call));
      if (!ok && error instanceof AgentHostCleanupError) {
        owners.push({ owner: error, retried: false });
        if (sessions.some((each) => each.closeFailed && !each.closed)) ownerExposed = true;
      }
    };
    void Promise.resolve().then(start).then((value) => { call.settled = { ok: true, value }; settled(); },
      (error: unknown) => { call.settled = { ok: false, error }; settled(); });
    return call;
  };

  /** A contract-keeping harness: the turn finishes, every receipt settles, and steering waits for a successful close. */
  const canonical = (latch: Latch): string | undefined => {
    const native = sessions.at(-1)!;
    if (latch.kind === "pull") return native.closed ? "end" : native.interrupted ? "complete_canceled" : "complete";
    if (latch.kind === "steer") return sessions[0]!.closed ? "delivered" : undefined;
    if (latch.kind === "callback") return "return";
    if (latch.kind === "consumer") return "next";
    return SETTLES[latch.kind];
  };
  const drain = async () => {
    for (let round = 0; round < 80; round += 1) {
      await settle();
      const latch = latches.pending.find((candidate) => canonical(candidate) !== undefined);
      if (latch === undefined) return;
      latch.release(canonical(latch)!);
    }
  };

  if (prefix === "streamed") {
    issue("stream", async () => {
      const iterator = session.stream("Stream the scripted turn.", { onRequest: approve })[Symbol.asyncIterator]();
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
        if (next.value.type === "turn.started" && await latches.hold("consumer", CALLBACK_VALUES.consumer) === "release") {
          await iterator.return?.();
          return "released";
        }
      }
      return undefined;
    });
  } else {
    const held = prefix === "blocked" ? "request.opened" : "turn.started";
    issue("run", () => session.run("Run the scripted turn.", { onRequest: approve, onEvent: async (event) => {
      if (event.type === held && await latches.hold("callback", CALLBACK_VALUES.callback) === "throw") throw new Error("The application's callback failed.");
    } }));
  }
  await settle();
  if (prefix === "requesting" || prefix === "completing") {
    latches.find("callback")!.release("return");
    await settle();
    latches.find("pull")!.release("request");
    await settle();
  }
  if (prefix === "blocked") {
    latches.find("pull")!.release("request");
    await settle();
  }
  if (prefix === "completing") {
    latches.find("pull#2")!.release("complete");
    await settle();
  }

  return {
    enabled() {
      const ran = calls[0]!.settled?.ok === true && calls[0]!.operation === "run";
      const commands = TURN_COMMANDS.filter((event) => event !== "retry" && !used.has(event) && (event !== "branch" || ran));
      const pairs = prefix !== "started" && prefix !== "uninterruptible" ? [] : SAME_TICK.filter((pair) => pair.split("+").every((part) => !used.has(part)));
      return [...releases(latches), ...commands, ...pairs, ...(owners.some((each) => !each.retried) ? ["retry"] : [])];
    },
    async apply(event) {
      if (applyRelease(latches, event)) return settle();
      latches.advance();
      for (const command of event.split("+")) {
        used.add(command);
        if (AUTHORITY.includes(command)) ownerExposed = false;
        if (command === "interrupt") issue("interrupt", () => session.interrupt());
        else if (command === "steer") issue("steer", () => session.steer!("Steer the scripted turn."));
        else if (command === "close") issue("close", () => session.close());
        else if (command === "dispose") issue("dispose", () => host.dispose());
        else if (command === "usage") issue("usage", async () => session.usage());
        else if (command === "branch") {
          const { turnId } = calls[0]!.settled!.value as AgentHostTurnResult;
          issue("branch", () => session.branch!({ throughTurnId: turnId }));
        }
        else if (command === "retry") {
          const next = owners.find((each) => !each.retried)!;
          next.retried = true;
          issue("retry", () => next.owner.retryCleanup());
        } else mock.timers.tick(TURN_TIMERS[command as keyof typeof TURN_TIMERS]);
      }
      await settle();
    },
    async finish() {
      await drain();
      reached(FINISH);
      for (const call of calls) if (call.settled === undefined && TEARDOWNS.includes(call.operation)) violations.push(`teardown-waits-for-time <- ${call.operation}`);
      mock.timers.tick(TURN_LIMITS.interruptTimeoutMs);
      await drain();
      const native = sessions[0]!;
      if (native.closeFailed && !native.closed && owners.length === 0 && !latches.pending.some((latch) => latch.kind === "close")) {
        for (const call of calls) if (call.settled === undefined) violations.push(`pending-behind-failed-close <- ${call.operation}`);
      }
      const turn = calls[0]!;
      if (turn.settled !== undefined && !used.has("close") && !used.has("dispose") && !used.has("idle") && latches.pending.length === 0) {
        const reused = issue("resume", () => host.resumeSession(session.sessionId));
        await settle();
        if (reused.settled?.ok === true) {
          const rerun = issue("rerun", () => (reused.settled!.value as AgentHostSession).run("Run again.", { onRequest: approve }));
          await drain();
          if (native.uncertain && native.turns > 1) violations.push("fenced-session-reused");
          if (rerun.settled?.ok === false) violations.push("reused-session-refused-its-turn");
        } else if (native.closed && !native.uncertain && !native.cleanupFailed
          && (!native.closeOwed || calls.some((call) => call.operation === "retry" && call.settled?.ok === true))) {
          violations.push("session-refused-after-confirmed-cleanup");
        }
      }
      ownerExposed = false;
      issue("dispose", () => host.dispose());
      await drain();
      for (let round = 0; round < 3; round += 1) {
        for (const each of owners.filter((candidate) => !candidate.retried)) {
          each.retried = true;
          issue("retry", () => each.owner.retryCleanup());
        }
        await drain();
      }
      for (const call of calls) if (call.settled === undefined) violations.push(`call-never-settled <- ${call.operation}`);
      return violations;
    },
  };
}
