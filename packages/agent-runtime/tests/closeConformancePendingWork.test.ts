// ------------------------------------------------------------------------------------------------
//                closeConformancePendingWork.test.ts - Close conformance requires pending native work
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentConfigurationRevisionId } from "@agen-ai/agent-protocol";

import { AgentProviderConformanceError, createFakeAgentProvider, createFakeAgentSessionId, createFakeAgentTurnId, runAgentProviderConformance } from "../src/testing/index.js";

test("close-beside-turn conformance refuses a scenario with no native work pending at close", async () => {
  const fake = createFakeAgentProvider({ capabilities: {
    ...createFakeAgentProvider().capabilities,
    sessions: { create: true, resume: false, branch: { kind: "unsupported" } },
    turns: { structuredOutput: { kind: "unsupported" }, interactionModes: ["default"], interrupt: false, steer: { kind: "unsupported" } },
    requests: { approval: { kind: "unsupported" }, elicitation: { kind: "unsupported" } },
    configuration: { kind: "managed" }, operations: { kind: "unsupported" },
    collaboration: { kind: "unsupported" }, generatedResources: { kind: "unsupported" },
  } });
  // This fake has no native control to dispatch, and each output pull settles immediately.
  const held = createFakeAgentSessionId("close-without-pending:held");
  const result = await runAgentProviderConformance({
    driver: fake.driver, definition: fake.definition, workingDirectory: "/workspace",
    configuration: { kind: "managed", revision: parseAgentConfigurationRevisionId("close-without-pending") },
    closeBesideTurn: { sessionId: held, timeoutMs: 500, cleanupTimeoutMs: 500 },
    createSessionId: createFakeAgentSessionId("close-without-pending:create"), resumeSessionId: createFakeAgentSessionId("close-without-pending:resume"),
    abortedSessionId: createFakeAgentSessionId("close-without-pending:aborted"), interruptionSessionId: createFakeAgentSessionId("close-without-pending:interrupt"),
    turn: { turnId: createFakeAgentTurnId("close-without-pending:turn"), interactionMode: "default", parts: [{ type: "text", text: "Ready output." }] },
    interruptionTurn: { turnId: createFakeAgentTurnId("close-without-pending:unused"), interactionMode: "default", parts: [{ type: "text", text: "Unused interruption." }] },
    resolutionFor() { throw new Error("Unexpected request."); },
  }).then((report) => ({ status: "fulfilled", report } as const), (error: unknown) => ({ status: "rejected", error } as const));

  if (result.status === "fulfilled") {
    assert.deepEqual(result.report.closeBesideTurn?.pendingAtClose, []);
    assert.fail("close_beside_turn passed despite observing pendingAtClose: [].");
  }
  assert.ok(result.error instanceof AgentProviderConformanceError);
  assert.equal(result.error.check, "close_beside_turn");
  assert.equal(fake.snapshot().closeCounts[held], 1);
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
});
