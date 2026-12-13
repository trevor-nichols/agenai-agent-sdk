// ------------------------------------------------------------------------------------------------
//                sessionUsabilityContract.test.ts - A validated session reports its native work fence
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentConfigurationRevisionId } from "@agen-ai/agent-protocol";

import { createAgentProviderRegistry, isAgentProviderSessionUsable } from "../src/index.js";
import { createFakeAgentProvider, createFakeAgentSessionId, createFakeAgentTurnId } from "../src/testing/index.js";

test("validated session usability reflects uncertain steering and close", async () => {
  const fake = createFakeAgentProvider({
    capabilities: { ...createFakeAgentProvider().capabilities, configuration: { kind: "managed" } },
    steeringResult: { status: "delivery_uncertain", error: { category: "provider", code: "steer_unconfirmed",
      message: "The harness could not confirm delivery.", recovery: { kind: "none" } } },
  });
  const registry = await createAgentProviderRegistry({ drivers: [fake.driver], definitions: [fake.definition] });
  const { adapter } = registry.requireInstance(fake.definition.instanceId);
  const open = (id: string) => adapter.createSession({
    sessionId: createFakeAgentSessionId(id), workingDirectory: "/workspace",
    configuration: { kind: "managed", revision: parseAgentConfigurationRevisionId("session-usability") },
    onBindingCreated() {},
  });

  try {
    const session = await open("session-usability:steering");
    try {
      const turnId = createFakeAgentTurnId("session-usability:turn");
      const iterator = session.startTurn({ turnId, interactionMode: "default", parts: [{ type: "text", text: "Start the turn." }] })
        .outputs[Symbol.asyncIterator]();
      const first = await iterator.next();
      assert.equal(first.done, false);
      assert.equal(first.value.kind, "event");
      assert.equal(first.value.event.type, "turn.started");
      assert.equal(isAgentProviderSessionUsable(session), true);
      assert.equal(session.steering.kind, "supported");
      const receipt = await session.steering.steerTurn({ turnId, parts: [{ type: "text", text: "Steer the turn." }] });
      assert.equal(receipt.status, "delivery_uncertain");
      assert.deepEqual(fake.snapshot().steeringInputs.map((input) => input.turnId), [turnId]);
      assert.equal(isAgentProviderSessionUsable(session), false);
      await session.close({ reason: "other" });
      assert.equal(isAgentProviderSessionUsable(session), false);
    } finally {
      await session.close({ reason: "other" });
    }

    const closeOnly = await open("session-usability:close-only");
    try {
      assert.equal(isAgentProviderSessionUsable(closeOnly), true);
      await closeOnly.close({ reason: "other" });
      assert.equal(isAgentProviderSessionUsable(closeOnly), false);
    } finally {
      await closeOnly.close({ reason: "other" });
    }
    assert.deepEqual(fake.snapshot().closeCounts, { "session-usability:steering": 1, "session-usability:close-only": 1 });
  } finally {
    await registry.dispose();
  }
});
