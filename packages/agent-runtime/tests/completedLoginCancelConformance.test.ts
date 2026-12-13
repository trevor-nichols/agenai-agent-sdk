// ------------------------------------------------------------------------------------------------
//                completedLoginCancelConformance.test.ts - Conformance accepts sign-in completing beside cancel
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentConfigurationRevisionId } from "@agen-ai/agent-protocol";

import { createAgentAuthenticationOutput, createAgentAuthenticationState, type AgentProviderDriver } from "../src/index.js";
import { createFakeAgentProvider, createFakeAgentSessionId, createFakeAgentTurnId, runAgentProviderConformance } from "../src/testing/index.js";

test("authentication conformance accepts a completed login that wins the cancellation race", { timeout: 5_000 }, async () => {
  const fake = createFakeAgentProvider({
    authentication: { flows: ["terminal"] },
    capabilities: {
      ...createFakeAgentProvider().capabilities,
      sessions: { create: true, resume: false, branch: { kind: "unsupported" } },
      turns: { structuredOutput: { kind: "unsupported" }, interactionModes: ["default"], interrupt: false, steer: { kind: "unsupported" } },
      requests: { approval: { kind: "unsupported" }, elicitation: { kind: "unsupported" } },
      configuration: { kind: "managed" }, operations: { kind: "unsupported" },
      collaboration: { kind: "unsupported" }, generatedResources: { kind: "unsupported" },
    },
  });
  const completed = Promise.withResolvers<void>();
  const effects: string[] = [];
  let signedIn = false;
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    const auth = instance.adapter.authentication;
    assert.equal(auth.kind, "supported");
    return {
      ...instance,
      authenticationState: { read() {
        const checkedAt = new Date().toISOString();
        return createAgentAuthenticationState(signedIn
          ? { status: "authenticated", method: "harness_login", accountLabel: "Signed in during cancel", checkedAt }
          : { status: "unauthenticated", checkedAt });
      } },
      adapter: { ...instance.adapter, authentication: {
        ...auth,
        async *start({ attemptId }) {
          try {
            effects.push("terminal login awaiting user");
            yield createAgentAuthenticationOutput({
              attemptId, occurredAt: new Date().toISOString(), status: "awaiting_user",
              interaction: { kind: "terminal", output: "Enter code", outputOffset: 0, acceptsInput: true },
            });
            await completed.promise;
            effects.push("completed output offered");
            yield createAgentAuthenticationOutput({ attemptId, occurredAt: new Date().toISOString(), status: "completed" });
          } finally {
            effects.push("reader drained");
          }
        },
        cancel() {
          signedIn = true;
          effects.push("cancel confirmed the completed sign-in");
          completed.resolve();
          return { status: "completed" };
        },
      } },
    };
  } };

  const report = await runAgentProviderConformance({
    driver, definition: fake.definition, workingDirectory: "/workspace",
    authenticationFlows: ["terminal"], authenticationReadTimeoutMs: 500,
    configuration: { kind: "managed", revision: parseAgentConfigurationRevisionId("completed-login-cancel") },
    createSessionId: createFakeAgentSessionId("completed-login-cancel:create"), resumeSessionId: createFakeAgentSessionId("completed-login-cancel:resume"),
    abortedSessionId: createFakeAgentSessionId("completed-login-cancel:aborted"), interruptionSessionId: createFakeAgentSessionId("completed-login-cancel:interrupt"),
    turn: { turnId: createFakeAgentTurnId("completed-login-cancel:turn"), interactionMode: "default", parts: [{ type: "text", text: "Test the provider." }] },
    interruptionTurn: { turnId: createFakeAgentTurnId("completed-login-cancel:unused"), interactionMode: "default", parts: [{ type: "text", text: "Unused interruption." }] },
    resolutionFor() { throw new Error("Unexpected request."); },
  }).finally(() => {
    assert.deepEqual(effects, ["terminal login awaiting user", "cancel confirmed the completed sign-in", "completed output offered", "reader drained"]);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  });
  assert.deepEqual(report.checks.filter((check) => check.startsWith("authentication_")), [
    "authentication_capability", "authentication_state", "authentication_flow", "authentication_read_beside_login", "authentication_respond",
  ]);
});
