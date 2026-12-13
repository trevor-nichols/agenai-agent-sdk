// ------------------------------------------------------------------------------------------------
//                authenticationConformance.test.ts - Sign-in reads beside a held login, checked by conformance
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentCapabilities, parseAgentConfigurationRevisionId, parseAgentSessionId, parseAgentTurnId } from "@agen-ai/agent-protocol";

import { createAgentAuthenticationOutput, type AgentProviderDriver } from "../src/index.js";
import { AgentProviderConformanceError, createFakeAgentProvider, runAgentProviderConformance } from "../src/testing/index.js";

function signInScenario(driver: AgentProviderDriver, fake: ReturnType<typeof createFakeAgentProvider>) {
  return {
    driver,
    definition: { ...fake.definition, driverConfiguration: { apiKey: "sk-fake-conformance" } },
    workingDirectory: "/workspace",
    configuration: { kind: "managed", revision: parseAgentConfigurationRevisionId("read-beside-login") },
    authenticationFlows: ["terminal"],
    createSessionId: parseAgentSessionId("read-beside-login:create"), resumeSessionId: parseAgentSessionId("read-beside-login:resume"),
    abortedSessionId: parseAgentSessionId("read-beside-login:aborted"), interruptionSessionId: parseAgentSessionId("read-beside-login:interrupt"),
    turn: { turnId: parseAgentTurnId("read-beside-login:turn"), interactionMode: "default", parts: [{ type: "text", text: "test" }] },
    interruptionTurn: { turnId: parseAgentTurnId("read-beside-login:unused"), interactionMode: "default", parts: [{ type: "text", text: "unused" }] },
    resolutionFor() { throw new Error("Unexpected request."); },
  } as const;
}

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

type Supported = Extract<Awaited<ReturnType<AgentProviderDriver["materialize"]>>["adapter"]["authentication"], { kind: "supported" }>;

/** The fake with its login port replaced and every sign-in read counted while it is pending. */
function withLogin(fake: ReturnType<typeof minimalFake>, login: (port: Supported) => Supported, reads: { count: number } = { count: 0 }): AgentProviderDriver {
  return { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    const { authentication } = instance.adapter;
    const state = instance.authenticationState!;
    if (authentication.kind !== "supported") throw new Error("The fake signs in.");
    return { ...instance, authenticationState: { read(input) { reads.count += 1; return state.read(input); } },
      adapter: { ...instance.adapter, authentication: login(authentication) } };
  } };
}

/**
 * A terminal login whose sign-in wins the race with its cancel: it reports `completed`, keeps writing terminal output
 * after it and ends; its cancel returns `receipt`.
 */
function completesBesideCancel(receipt: "completed" | "canceled") {
  return (port: Supported): Supported => {
    const canceled = new Map<string, PromiseWithResolvers<void>>();
    const of = (attemptId: string) => canceled.get(attemptId) ?? canceled.set(attemptId, Promise.withResolvers<void>()).get(attemptId)!;
    return { ...port,
      async *start(input) {
        const outputs = port.start(input)[Symbol.asyncIterator]();
        try {
          const prompt = await outputs.next();
          if (!prompt.done) yield prompt.value;
          await of(input.attemptId).promise;
          const occurredAt = new Date().toISOString();
          yield createAgentAuthenticationOutput({ attemptId: input.attemptId, status: "completed", occurredAt });
          yield createAgentAuthenticationOutput({ attemptId: input.attemptId, status: "awaiting_user", occurredAt,
            interaction: { kind: "terminal", output: "Signed in.\n", outputOffset: 0, acceptsInput: false } });
        } finally {
          await outputs.return?.();
        }
      },
      async cancel(input) {
        of(input.attemptId).resolve();
        return { status: receipt };
      } };
  };
}

/** Resolves once `signal` aborts. */
function aborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted === true) resolve();
    else signal?.addEventListener("abort", () => resolve(), { once: true });
  });
}

test("conformance accepts either definitive cancel, ends a login whose cancel or cleanup waits for its abort, and reports the read only once it ran",
  async (t) => {
    const cases: Readonly<Record<string, (port: Supported) => Supported>> = {
      "a cancel that completes": (port) => ({ ...port, async cancel(input) { await port.cancel(input); return { status: "completed" }; } }),
      "a cancel that returns only once its attempt's signal aborts": (port) => {
        const signals = new Map<string, AbortSignal | undefined>();
        return { ...port,
          start(input) { signals.set(input.attemptId, input.signal); return port.start(input); },
          async cancel(input) {
            const result = await port.cancel(input);
            await aborted(signals.get(input.attemptId));
            return result;
          } };
      },
      "a cancel that returns only once the login's own cleanup ran": (port) => {
        const cleaned = new Map<string, PromiseWithResolvers<void>>();
        const cleanup = (attemptId: string) => cleaned.get(attemptId) ?? cleaned.set(attemptId, Promise.withResolvers<void>()).get(attemptId)!;
        return { ...port,
          async *start(input) {
            try {
              yield* port.start(input);
            } finally {
              cleanup(input.attemptId).resolve();
            }
          },
          async cancel(input) {
            const result = await port.cancel(input);
            await cleanup(input.attemptId).promise;
            return result;
          } };
      },
      "a cleanup that waits for the attempt's abort": (port) => ({ ...port, async *start(input) {
        yield* port.start(input);
        await aborted(input.signal);
      } }),
      "a login that completes beside its cancel, with a completed receipt, and writes on": completesBesideCancel("completed"),
      "a login that ends without a canceled progress": (port) => ({ ...port, async *start(input) {
        for await (const output of port.start(input)) {
          if (output.kind === "authentication" && output.progress.status === "canceled") return;
          yield output;
        }
      } }),
    };
    for (const [name, login] of Object.entries(cases)) {
      await t.test(name, { timeout: 20_000 }, async () => {
        const fake = minimalFake();
        const reads = { count: 0 };
        const report = await runAgentProviderConformance(signInScenario(withLogin(fake, login, reads), fake));
        const index = report.checks.indexOf("authentication_flow");
        assert.deepEqual(report.checks.slice(index, index + 2), ["authentication_flow", "authentication_read_beside_login"]);
        assert.ok(reads.count >= 2, "The read beside the held login must actually run.");
      });
    }
  });

test("conformance refuses a sign-in read that waits for a held login iterator's own cleanup", async () => {
  const fake = minimalFake();
  let lock = Promise.resolve();
  const locking: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    const { authentication } = instance.adapter;
    const state = instance.authenticationState!;
    if (authentication.kind !== "supported") throw new Error("The fake signs in.");
    return { ...instance,
      authenticationState: { async read(input) {
        await lock;
        return state.read(input);
      } },
      adapter: { ...instance.adapter, authentication: { ...authentication, async *start(input) {
        const held = Promise.withResolvers<void>();
        lock = held.promise;
        try {
          yield* authentication.start(input);
        } finally {
          held.resolve();
        }
      } } } };
  } };
  await assert.rejects(runAgentProviderConformance({ ...signInScenario(locking, fake), authenticationReadTimeoutMs: 50 }),
    (error) => error instanceof AgentProviderConformanceError && error.check === "authentication_read_beside_login");
});

test("conformance refuses a login whose completed progress disagrees with a canceled receipt", async () => {
  const fake = minimalFake();
  await assert.rejects(runAgentProviderConformance(signInScenario(withLogin(fake, completesBesideCancel("canceled")), fake)),
    (error) => error instanceof AgentProviderConformanceError && error.check === "authentication_flow");
});
