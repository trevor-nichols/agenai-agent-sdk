// ------------------------------------------------------------------------------------------------
//                loginCancelConformance.test.ts - Conformance cancels logins that need abort to clean up
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { createAgentAuthenticationOutput, type AgentProviderDriver } from "../src/index.js";
import {
  createFakeAgentProvider, createFakeAgentSessionId, createFakeAgentTurnId, runAgentProviderConformance,
  type AgentProviderConformanceScenario,
} from "../src/testing/index.js";

test("authentication conformance releases abort-dependent login cleanup before joining cancel", { timeout: 5_000 }, async () => {
  const defaults = createFakeAgentProvider().capabilities;
  const fake = createFakeAgentProvider({
    authentication: { flows: ["terminal"] },
    capabilities: {
      ...defaults,
      sessions: { create: true, resume: false, branch: { kind: "unsupported" } },
      turns: { structuredOutput: { kind: "unsupported" }, interactionModes: ["default"], interrupt: false, steer: { kind: "unsupported" } },
      requests: { approval: { kind: "unsupported" }, elicitation: { kind: "unsupported" } },
      configuration: { kind: "managed" },
      operations: { kind: "unsupported" },
      collaboration: { kind: "unsupported" },
      generatedResources: { kind: "unsupported" },
    },
  });
  const rescue = new AbortController();
  const effects: string[] = [];
  const nativeCleanup = Promise.withResolvers<void>();
  let releaseReader: (() => Promise<void>) | undefined;
  const driver: AgentProviderDriver = {
    ...fake.driver,
    async materialize(definition) {
      const instance = await fake.driver.materialize(definition);
      const auth = instance.adapter.authentication;
      assert.equal(auth.kind, "supported");
      return {
        ...instance,
        adapter: {
          ...instance.adapter,
          authentication: {
            ...auth,
            start({ attemptId, signal }) {
              assert.ok(signal);
              const iterator = (async function* () {
                try {
                  yield createAgentAuthenticationOutput({
                    attemptId, occurredAt: new Date().toISOString(), status: "awaiting_user",
                    interaction: { kind: "terminal", output: "Enter code", outputOffset: 0, acceptsInput: true },
                  });
                } finally {
                  const stop = AbortSignal.any([signal, rescue.signal]);
                  if (!stop.aborted) await new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
                  effects.push(signal.aborted ? "attempt aborted" : "fixture released attempt");
                  effects.push("login reader drained");
                  nativeCleanup.resolve();
                }
              })();
              releaseReader = async () => { await iterator.return(undefined); };
              return iterator;
            },
            async cancel() {
              effects.push("cancel entered");
              await nativeCleanup.promise;
              effects.push("cancel confirmed");
              return { status: "canceled" };
            },
          },
        },
      };
    },
  };
  const conformance = runAgentProviderConformance({
    driver,
    definition: fake.definition,
    workingDirectory: "/workspace",
    configuration: {
      kind: "managed",
      // The scenario's session admission validates this fixed fixture ID.
      revision: "cancel-conformance:configuration" as AgentProviderConformanceScenario["configuration"]["revision"],
    },
    authenticationFlows: ["terminal"],
    createSessionId: createFakeAgentSessionId("cancel-conformance:create"),
    resumeSessionId: createFakeAgentSessionId("cancel-conformance:resume"),
    abortedSessionId: createFakeAgentSessionId("cancel-conformance:aborted"),
    interruptionSessionId: createFakeAgentSessionId("cancel-conformance:interrupt"),
    turn: { turnId: createFakeAgentTurnId("cancel-conformance:run"), interactionMode: "default", parts: [{ type: "text", text: "Run." }] },
    interruptionTurn: { turnId: createFakeAgentTurnId("cancel-conformance:unused"), interactionMode: "default", parts: [{ type: "text", text: "Stop." }] },
    resolutionFor() { throw new Error("Unexpected request in a provider with requests disabled."); },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const report = await Promise.race([conformance, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Conformance waited for cancel without aborting the login that would release it.")), 1_000);
    })]);
    assert.deepEqual(report.checks.filter((check) => check.startsWith("authentication_")), [
      "authentication_capability", "authentication_state", "authentication_flow", "authentication_read_beside_login", "authentication_respond",
    ]);
    assert.equal(effects.filter((effect) => effect === "cancel entered").length, 1);
    assert.deepEqual(effects.filter((effect) => effect !== "cancel entered"), ["attempt aborted", "login reader drained", "cancel confirmed"]);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  } finally {
    clearTimeout(timer);
    rescue.abort();
    await releaseReader?.();
    await conformance.catch(() => undefined);
  }
});
