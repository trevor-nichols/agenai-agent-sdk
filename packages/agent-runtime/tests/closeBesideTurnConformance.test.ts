// ------------------------------------------------------------------------------------------------
//                closeBesideTurnConformance.test.ts - A close beside a held turn settles before its iterator returns
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import {
  parseAgentCapabilities,
  parseAgentConfigurationRevisionId,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentRequest,
  type AgentRequestResolution,
} from "@agen-ai/agent-protocol";

import type { AgentProviderDriver } from "../src/index.js";
import { AgentProviderConformanceError, createFakeAgentProvider, runAgentProviderConformance } from "../src/testing/index.js";

function minimalFake(steering = false) {
  const base = createFakeAgentProvider().capabilities;
  return createFakeAgentProvider({
    capabilities: parseAgentCapabilities({
      ...base,
      sessions: { create: true, resume: false, branch: { kind: "unsupported" } },
      turns: { structuredOutput: { kind: "unsupported" }, interactionModes: ["default"], interrupt: false, steer: steering ? base.turns.steer : { kind: "unsupported" } },
      requests: { approval: base.requests.approval, elicitation: { kind: "unsupported" } },
      configuration: { kind: "managed" }, operations: { kind: "unsupported" },
      collaboration: { kind: "unsupported" }, generatedResources: { kind: "unsupported" },
    }),
  });
}

/** A monotonic clock the test advances itself, so a boundary is judged on the provider's simulated time alone. */
function manualClock() {
  let now = 0;
  return { clock: () => now, advance: (milliseconds: number) => { now += milliseconds; } };
}

function scenario(driver: AgentProviderDriver, fake: ReturnType<typeof minimalFake>,
  closeBesideTurn: false | Readonly<{ timeoutMs: number; cleanupTimeoutMs?: number }> = { timeoutMs: 500 }, clock?: () => number) {
  return {
    driver,
    definition: fake.definition,
    workingDirectory: "/workspace",
    configuration: { kind: "managed", revision: parseAgentConfigurationRevisionId("close-beside-turn") },
    ...(closeBesideTurn === false ? {} : { closeBesideTurn: { sessionId: parseAgentSessionId("close-beside-turn:held"), ...closeBesideTurn } }),
    ...(clock === undefined ? {} : { clock }),
    createSessionId: parseAgentSessionId("close-beside-turn:create"), resumeSessionId: parseAgentSessionId("close-beside-turn:resume"),
    abortedSessionId: parseAgentSessionId("close-beside-turn:aborted"), interruptionSessionId: parseAgentSessionId("close-beside-turn:interrupt"),
    turn: { turnId: parseAgentTurnId("close-beside-turn:turn"), interactionMode: "default", parts: [{ type: "text", text: "test" }] },
    interruptionTurn: { turnId: parseAgentTurnId("close-beside-turn:unused"), interactionMode: "default", parts: [{ type: "text", text: "unused" }] },
    resolutionFor(request: AgentRequest): AgentRequestResolution {
      if (request.requestKind !== "approval") throw new TypeError("Expected the fake approval.");
      return { requestKind: "approval", requestId: request.requestId, disposition: "selected", optionId: request.options[0]!.optionId };
    },
  } as const;
}

const fallback = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); });

/**
 * The fake with one behavior of the held session changed beneath the runtime: its native close, native steer or next pull
 * waits for the raw turn iterator's `return()` (each with a fallback that keeps the test bounded); or, on `time`, its
 * iterator's own cleanup takes 250 ms while its close stays prompt, its next pull settles 100 ms after its close, or its
 * close itself takes 100 ms; or its next pull is held until its close.
 */
function changed(fake: ReturnType<typeof minimalFake>,
  change: "close" | "steer" | "pull" | "slow cleanup" | "late pull" | "late close" | "held pull" | "refused steer",
  time = manualClock()): AgentProviderDriver {
  return { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
      const session = await instance.adapter.createSession(input);
      if (input.sessionId !== "close-beside-turn:held") return session;
      const returned = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const released = Promise.race([returned.promise, fallback(1_500)]);
      return { ...session,
        ...(change !== "steer" || session.steering.kind !== "supported" ? {} : { steering: { ...session.steering, async steerTurn() {
          await released;
          return { status: "delivery_uncertain", error: { category: "provider", code: "fake_steer_released", message: "Released.", recovery: { kind: "none" } } };
        } } }),
        ...(change !== "refused steer" || session.steering.kind !== "supported" ? {} : { steering: { ...session.steering, steerTurn() {
          throw new Error("The harness refused the steering input at once.");
        } } }),
        startTurn(turnInput) {
          const execution = session.startTurn(turnInput);
          return { ...execution, outputs: { [Symbol.asyncIterator]() {
            const iterator = execution.outputs[Symbol.asyncIterator]();
            let started = false;
            return {
              async next() {
                if (change === "pull" && started) return released.then(() => ({ done: true as const, value: undefined }));
                if (change === "held pull" && started) await closed.promise;
                if (change === "late pull" && started) {
                  await closed.promise;
                  await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
                  time.advance(100);
                }
                const next = await iterator.next();
                started ||= !next.done && next.value.kind === "event" && next.value.event.type === "turn.started";
                return next;
              },
              async return() {
                returned.resolve();
                if (change === "slow cleanup") time.advance(250);
                return iterator.return?.() ?? { done: true as const, value: undefined };
              },
            };
          } } };
        },
        async close(closeInput) {
          if (change === "close") await released;
          await session.close(closeInput);
          if (change === "late close") time.advance(100);
          closed.resolve();
        } };
    } } };
  } };
}

const refused = (error: unknown) => error instanceof AgentProviderConformanceError && error.check === "close_beside_turn";

test("conformance reports close_beside_turn only when the scenario asks, and passes the fake with and without steering", async () => {
  for (const steering of [false, true]) {
    const fake = minimalFake(steering);
    assert.ok((await runAgentProviderConformance(scenario(fake.driver, fake))).checks.includes("close_beside_turn"));
  }
  const fake = minimalFake();
  assert.equal((await runAgentProviderConformance(scenario(fake.driver, fake, false))).checks.includes("close_beside_turn"), false);
});

test("conformance reports the native operations in flight at the close: the pull an open request holds and its resolution", async () => {
  const fake = minimalFake(true);
  assert.deepEqual((await runAgentProviderConformance(scenario(fake.driver, fake))).closeBesideTurn, { pendingAtClose: ["pull", "request_resolution"] });
  const holding = minimalFake();
  const report = await runAgentProviderConformance(scenario(changed(holding, "held pull"), holding));
  assert.deepEqual(report.closeBesideTurn, { pendingAtClose: ["pull"] });
  assert.equal((await runAgentProviderConformance(scenario(fake.driver, fake, false))).closeBesideTurn, undefined);
});

test("conformance observes a steer the provider refuses at once in the tick it dispatches it, so no rejection goes unhandled", async () => {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", record);
  try {
    const fake = minimalFake(true);
    const report = await runAgentProviderConformance(scenario(changed(fake, "refused steer"), fake));
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    assert.ok(report.checks.includes("close_beside_turn"));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", record);
  }
});

test("conformance refuses close_beside_turn when the turn holds no native work at the close", async () => {
  const base = createFakeAgentProvider().capabilities;
  const idle = createFakeAgentProvider({ capabilities: parseAgentCapabilities({ ...base,
    sessions: { create: true, resume: false, branch: { kind: "unsupported" } },
    turns: { structuredOutput: { kind: "unsupported" }, interactionModes: ["default"], interrupt: false, steer: { kind: "unsupported" } },
    requests: { approval: { kind: "unsupported" }, elicitation: { kind: "unsupported" } },
    configuration: { kind: "managed" }, operations: { kind: "unsupported" },
    collaboration: { kind: "unsupported" }, generatedResources: { kind: "unsupported" } }) });
  await assert.rejects(runAgentProviderConformance(scenario(idle.driver, idle as ReturnType<typeof minimalFake>)), refused);
});

test("conformance times the provider's own close, so iterator cleanup slower than the close budget still passes", async () => {
  const fake = minimalFake();
  const time = manualClock();
  const report = await runAgentProviderConformance(scenario(changed(fake, "slow cleanup", time), fake, { timeoutMs: 50 }, time.clock));
  assert.ok(report.checks.includes("close_beside_turn"));
});

test("conformance judges each close phase on the clock against its own 20 ms deadline, which 100 ms or more misses", async (t) => {
  const phases = [
    ["late close", { timeoutMs: 20, cleanupTimeoutMs: 500 }, /provider's close did not settle in time/],
    ["late pull", { timeoutMs: 500, cleanupTimeoutMs: 20 }, /in flight at the close/],
    ["slow cleanup", { timeoutMs: 500, cleanupTimeoutMs: 20 }, /did not finish the turn iterator's cleanup in time/],
  ] as const;
  for (const [change, budgets, missed] of phases) {
    await t.test(change, async () => {
      const fake = minimalFake();
      const time = manualClock();
      await assert.rejects(runAgentProviderConformance(scenario(changed(fake, change, time), fake, budgets, time.clock)),
        (error: unknown) => refused(error) && missed.test((error as Error).message));
    });
  }
});

test("conformance refuses a native close, a native steer or a native pull that waits for the turn iterator's return()", async (t) => {
  for (const change of ["close", "steer", "pull"] as const) {
    await t.test(change, async () => {
      const fake = minimalFake(change === "steer");
      await assert.rejects(runAgentProviderConformance(scenario(changed(fake, change), fake, { timeoutMs: 300, cleanupTimeoutMs: 400 })), refused);
    });
  }
});

/** A driver whose provider key, multiplicity and `materialize` live on its class's prototype, over private state. */
class ClassDriver implements AgentProviderDriver {
  readonly #inner: AgentProviderDriver;
  constructor(inner: AgentProviderDriver) { this.#inner = inner; }
  get providerKey() { return this.#inner.providerKey; }
  get supportsMultipleInstances() { return this.#inner.supportsMultipleInstances; }
  materialize(definition: Parameters<AgentProviderDriver["materialize"]>[0]) { return this.#inner.materialize(definition); }
}

test("conformance with close_beside_turn accepts a class-backed driver as it does without the check", async () => {
  const fake = minimalFake();
  const driver = new ClassDriver(fake.driver);
  assert.equal((await runAgentProviderConformance(scenario(driver, fake, false))).checks.includes("close_beside_turn"), false);
  assert.ok((await runAgentProviderConformance(scenario(driver, fake, { timeoutMs: 500 }))).checks.includes("close_beside_turn"));
});

/** The same provider object as a class instance: each member is a prototype getter over state keyed by the instance itself. */
function classBacked<Target extends object>(target: Target): Target {
  const state = new WeakMap<object, Target>();
  class Backed { constructor() { state.set(this, target); } }
  for (const key of Reflect.ownKeys(target)) {
    Object.defineProperty(Backed.prototype, key, { get(this: object) { return Reflect.get(state.get(this)!, key); } });
  }
  return new Backed() as Target;
}

/**
 * The fake with its driver, instance and adapter class-backed: the layers the runtime itself accepts as class instances
 * (it requires sessions and turn executions with their own members).
 */
function classBackedProvider(fake: ReturnType<typeof minimalFake>): AgentProviderDriver {
  return classBacked<AgentProviderDriver>({ ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return classBacked({ ...instance, adapter: classBacked({ ...instance.adapter }) });
  } });
}

test("conformance with close_beside_turn accepts a provider class-backed at every layer the runtime accepts as a class", async () => {
  const fake = minimalFake(true);
  const driver = classBackedProvider(fake);
  assert.equal((await runAgentProviderConformance(scenario(driver, fake, false))).checks.includes("close_beside_turn"), false);
  assert.ok((await runAgentProviderConformance(scenario(driver, fake))).checks.includes("close_beside_turn"));
});
