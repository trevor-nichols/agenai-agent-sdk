// ------------------------------------------------------------------------------------------------
//                classDriverCloseConformance.test.ts - Close conformance accepts prototype-based drivers
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentConfigurationRevisionId, parseAgentSessionId, parseAgentTurnId } from "@agen-ai/agent-protocol";

import type { AgentProviderDriver, AgentProviderInstanceDefinition } from "../src/index.js";
import { createFakeAgentProvider, runAgentProviderConformance } from "../src/testing/index.js";

test("close-beside-turn conformance accepts a driver with prototype getters and method", async () => {
  const fake = createFakeAgentProvider({ capabilities: {
    ...createFakeAgentProvider().capabilities,
    sessions: { create: true, resume: false, branch: { kind: "unsupported" } },
    turns: { structuredOutput: { kind: "unsupported" }, interactionModes: ["default"], interrupt: false, steer: { kind: "unsupported" } },
    requests: { approval: { kind: "unsupported" }, elicitation: { kind: "unsupported" } },
    configuration: { kind: "managed" }, operations: { kind: "unsupported" },
    collaboration: { kind: "unsupported" }, generatedResources: { kind: "unsupported" },
  } });

  const heldSessionId = parseAgentSessionId("class-driver-close:held");
  const closed = Promise.withResolvers<void>();
  // The held session's pull after `turn.started` stays pending until its native close, so the check has work in flight.
  const holding: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
      const session = await instance.adapter.createSession(input);
      if (input.sessionId !== heldSessionId) return session;
      return { ...session,
        async close(closeInput) {
          await session.close(closeInput);
          closed.resolve();
        },
        startTurn(turnInput) {
          const turn = session.startTurn(turnInput);
          return { ...turn, outputs: (async function* () {
            for await (const output of turn.outputs) {
              yield output;
              if (output.kind === "event" && output.event.type === "turn.started") await closed.promise;
            }
          })() };
        } };
    } } };
  } };

  class ClassDriver implements AgentProviderDriver {
    readonly #delegate = holding;

    get providerKey() { return this.#delegate.providerKey; }
    get supportsMultipleInstances() { return this.#delegate.supportsMultipleInstances; }

    materialize(definition: AgentProviderInstanceDefinition) {
      return this.#delegate.materialize(definition);
    }
  }

  const report = await runAgentProviderConformance({
    driver: new ClassDriver(), definition: fake.definition, workingDirectory: "/workspace",
    configuration: { kind: "managed", revision: parseAgentConfigurationRevisionId("class-driver-close") },
    closeBesideTurn: { sessionId: heldSessionId, timeoutMs: 500, cleanupTimeoutMs: 500 },
    createSessionId: parseAgentSessionId("class-driver-close:create"), resumeSessionId: parseAgentSessionId("class-driver-close:resume"),
    abortedSessionId: parseAgentSessionId("class-driver-close:aborted"), interruptionSessionId: parseAgentSessionId("class-driver-close:interrupt"),
    turn: { turnId: parseAgentTurnId("class-driver-close:turn"), interactionMode: "default", parts: [{ type: "text", text: "Check the class driver." }] },
    interruptionTurn: { turnId: parseAgentTurnId("class-driver-close:unused"), interactionMode: "default", parts: [{ type: "text", text: "Unused interruption." }] },
    resolutionFor() { throw new Error("Unexpected request."); },
  });

  assert.ok(report.checks.includes("close_beside_turn"));
  assert.deepEqual(report.closeBesideTurn?.pendingAtClose, ["pull"]);
  const native = fake.snapshot();
  assert.equal(native.closeCounts[heldSessionId], 1);
  assert.equal(native.instanceDisposeCount, 1);
});
