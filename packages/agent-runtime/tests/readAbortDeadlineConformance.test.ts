// ------------------------------------------------------------------------------------------------
//                readAbortDeadlineConformance.test.ts - The instance read deadline starts at abort
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentConfigurationRevisionId, parseAgentSessionId, parseAgentTurnId } from "@agen-ai/agent-protocol";

import type { AgentProviderDriver } from "../src/index.js";
import { createFakeAgentProvider, runAgentProviderConformance } from "../src/testing/index.js";

test("a short instance read check allows a readiness read that settles on abort", async () => {
  const capabilities = createFakeAgentProvider().capabilities;
  const fake = createFakeAgentProvider({ capabilities: {
    ...capabilities,
    sessions: { create: true, resume: false, branch: { kind: "unsupported" } },
    turns: { structuredOutput: { kind: "unsupported" }, interactionModes: ["default"], interrupt: false, steer: { kind: "unsupported" } },
    requests: { approval: { kind: "unsupported" }, elicitation: { kind: "unsupported" } },
    configuration: { kind: "managed" }, operations: { kind: "unsupported" },
    collaboration: { kind: "unsupported" }, generatedResources: { kind: "unsupported" },
  } });
  const nativeEffects: string[] = [];
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return {
      ...instance,
      async checkReadiness(input) {
        const signal = input?.signal;
        if (signal === undefined) return instance.checkReadiness(input);
        nativeEffects.push("read entered");
        if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        nativeEffects.push("read aborted");
        signal.throwIfAborted();
        return instance.checkReadiness(input);
      },
      async dispose() {
        nativeEffects.push("instance disposed");
        await instance.dispose();
      },
    };
  } };

  const report = await runAgentProviderConformance({
    driver, definition: fake.definition, workingDirectory: "/workspace",
    configuration: { kind: "managed", revision: parseAgentConfigurationRevisionId("read-abort-deadline") },
    instanceReadAbortTimeoutMs: 500,
    createSessionId: parseAgentSessionId("read-abort-deadline:create"),
    resumeSessionId: parseAgentSessionId("read-abort-deadline:resume"),
    abortedSessionId: parseAgentSessionId("read-abort-deadline:aborted"),
    interruptionSessionId: parseAgentSessionId("read-abort-deadline:interrupt"),
    turn: { turnId: parseAgentTurnId("read-abort-deadline:turn"), interactionMode: "default", parts: [{ type: "text", text: "Check readiness before a turn." }] },
    interruptionTurn: { turnId: parseAgentTurnId("read-abort-deadline:unused"), interactionMode: "default", parts: [{ type: "text", text: "Unused interruption." }] },
    resolutionFor() { throw new Error("Unexpected request."); },
  });

  assert.ok(report.checks.includes("instance_read_abort"));
  assert.deepEqual(nativeEffects, ["read entered", "read aborted", "instance disposed"]);
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
});
