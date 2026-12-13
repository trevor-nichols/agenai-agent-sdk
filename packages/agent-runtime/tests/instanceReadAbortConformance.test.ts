// ------------------------------------------------------------------------------------------------
//                instanceReadAbortConformance.test.ts - Instance reads settle after their abort, independently of disposal
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentCapabilities, parseAgentConfigurationRevisionId, parseAgentSessionId, parseAgentTurnId } from "@agen-ai/agent-protocol";

import type { AgentProviderDriver } from "../src/index.js";
import { AgentProviderConformanceError, createFakeAgentProvider, runAgentProviderConformance } from "../src/testing/index.js";

function minimalFake() {
  return createFakeAgentProvider({
    authentication: { flows: ["terminal"], requireCredentials: true },
    capabilities: parseAgentCapabilities({
      ...createFakeAgentProvider().capabilities,
      sessions: { create: true, resume: false, branch: { kind: "unsupported" } },
      turns: { structuredOutput: { kind: "unsupported" }, interactionModes: ["default"], interrupt: false, steer: { kind: "unsupported" } },
      requests: { approval: { kind: "unsupported" }, elicitation: { kind: "unsupported" } },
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

function scenario(driver: AgentProviderDriver, fake: ReturnType<typeof minimalFake>, instanceReadAbortTimeoutMs = 500, clock?: () => number) {
  return {
    driver,
    definition: { ...fake.definition, driverConfiguration: { apiKey: "sk-fake-read-abort" } },
    workingDirectory: "/workspace",
    configuration: { kind: "managed", revision: parseAgentConfigurationRevisionId("read-abort") },
    instanceReadAbortTimeoutMs,
    ...(clock === undefined ? {} : { clock }),
    createSessionId: parseAgentSessionId("read-abort:create"), resumeSessionId: parseAgentSessionId("read-abort:resume"),
    abortedSessionId: parseAgentSessionId("read-abort:aborted"), interruptionSessionId: parseAgentSessionId("read-abort:interrupt"),
    turn: { turnId: parseAgentTurnId("read-abort:turn"), interactionMode: "default", parts: [{ type: "text", text: "test" }] },
    interruptionTurn: { turnId: parseAgentTurnId("read-abort:unused"), interactionMode: "default", parts: [{ type: "text", text: "unused" }] },
    resolutionFor() { throw new Error("Unexpected request."); },
  } as const;
}

/** The fake whose chosen instance read ignores its abort and settles only once the instance is disposed. */
function readUntilDisposed(fake: ReturnType<typeof minimalFake>, read: "readiness" | "sign-in state"): AgentProviderDriver {
  return { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    const disposed = Promise.withResolvers<void>();
    let reads = 0;
    const held = async <Value>(settle: () => Value | Promise<Value>) => {
      reads += 1;
      if (reads > 1) await disposed.promise;
      return settle();
    };
    const state = instance.authenticationState;
    if (state === undefined) throw new Error("The fake signs in.");
    return { ...instance,
      ...(read === "readiness" ? { checkReadiness: (input) => held(() => instance.checkReadiness(input)) }
        : { authenticationState: { read: (input) => held(() => state.read(input)) } }),
      async dispose() {
        disposed.resolve();
        await instance.dispose();
      },
    };
  } };
}

test("conformance reports instance_read_abort only when the scenario asks, and the fake's reads settle after their abort", async () => {
  const fake = minimalFake();
  const report = await runAgentProviderConformance(scenario(fake.driver, fake));
  assert.ok(report.checks.includes("instance_read_abort"));
  const { instanceReadAbortTimeoutMs: _omitted, ...without } = scenario(fake.driver, fake);
  assert.equal((await runAgentProviderConformance(without)).checks.includes("instance_read_abort"), false);
});

test("conformance aborts each read it checks: a read that settles only on its abort passes", async () => {
  const fake = minimalFake();
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    let reads = 0;
    return { ...instance, async checkReadiness(input) {
      reads += 1;
      if (reads > 1) await new Promise<void>((resolve) => input?.signal?.addEventListener("abort", () => resolve(), { once: true }));
      return instance.checkReadiness(input);
    } };
  } };
  assert.ok((await runAgentProviderConformance(scenario(driver, fake))).checks.includes("instance_read_abort"));
});

test("conformance starts a read's deadline just before its abort, not when the read is entered", async () => {
  const fake = minimalFake();
  const time = manualClock();
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, async checkReadiness(input) {
      const signal = input?.signal;
      if (signal !== undefined) {
        time.advance(10);
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      return instance.checkReadiness(input);
    } };
  } };
  assert.ok((await runAgentProviderConformance(scenario(driver, fake, 1, time.clock))).checks.includes("instance_read_abort"));
});

test("conformance counts a read's synchronous abort cleanup against its deadline", async () => {
  const fake = minimalFake();
  const time = manualClock();
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    let reads = 0;
    return { ...instance, async checkReadiness(input) {
      reads += 1;
      if (reads > 1) {
        await new Promise<void>((resolve) => input?.signal?.addEventListener("abort", () => {
          time.advance(200);
          resolve();
        }, { once: true }));
      }
      return instance.checkReadiness(input);
    } };
  } };
  await assert.rejects(runAgentProviderConformance(scenario(driver, fake, 20, time.clock)),
    (error: unknown) => error instanceof AgentProviderConformanceError && error.check === "instance_read_abort");
});

test("conformance refuses an instance read that settles only once its instance is disposed", async (t) => {
  for (const read of ["readiness", "sign-in state"] as const) {
    await t.test(read, async () => {
      const fake = minimalFake();
      await assert.rejects(runAgentProviderConformance(scenario(readUntilDisposed(fake, read), fake)),
        (error: unknown) => error instanceof AgentProviderConformanceError && error.check === "instance_read_abort");
    });
  }
});
