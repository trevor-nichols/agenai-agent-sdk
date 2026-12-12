// ------------------------------------------------------------------------------------------------
//                sessionUsability.test.ts - The runtime's fence query on the sessions it validated
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentConfigurationRevisionId } from "@agen-ai/agent-protocol";

import { createAgentProviderRegistry, isAgentProviderSessionUsable, type AgentProviderSession, type AgentTurnSteeringResult } from "../src/index.js";
import { createFakeAgentProvider, createFakeAgentSessionId, createFakeAgentTurnId } from "../src/testing/index.js";

const UNCERTAIN: AgentTurnSteeringResult = { status: "delivery_uncertain",
  error: { category: "provider", code: "fake_steer_unconfirmed", message: "Unconfirmed.", recovery: { kind: "none" } } };

async function startedSession(steeringResult?: AgentTurnSteeringResult) {
  const fake = createFakeAgentProvider({ capabilities: { ...createFakeAgentProvider().capabilities, configuration: { kind: "managed" } },
    ...(steeringResult === undefined ? {} : { steeringResult }) });
  const registry = await createAgentProviderRegistry({ drivers: [fake.driver], definitions: [fake.definition] });
  const session = await registry.requireInstance(fake.definition.instanceId).adapter.createSession({
    sessionId: createFakeAgentSessionId("usability"), workingDirectory: "/workspace",
    configuration: { kind: "managed", revision: parseAgentConfigurationRevisionId("usability") }, onBindingCreated() {},
  });
  const turnId = createFakeAgentTurnId("usability:turn");
  const iterator = session.startTurn({ turnId, interactionMode: "default", parts: [{ type: "text", text: "Start." }] }).outputs[Symbol.asyncIterator]();
  const started = await iterator.next();
  assert.equal(!started.done && started.value.kind === "event" && started.value.event.type, "turn.started");
  const steer = () => {
    if (session.steering.kind !== "supported") throw new TypeError("The fake steers.");
    return session.steering.steerTurn({ turnId, parts: [{ type: "text", text: "Steer." }] });
  };
  return { session, iterator, steer, dispose: async () => { await session.close({ reason: "other" }); await registry.dispose(); } };
}

test("a session the runtime never validated reports usable: the query answers only for the runtime's own fence", () => {
  assert.equal(isAgentProviderSessionUsable({} as AgentProviderSession), true);
});

test("a validated session stays usable through a delivered steer, and is fenced by an uncertain one", async () => {
  const delivered = await startedSession();
  try {
    assert.equal((await delivered.steer()).status, "delivered");
    assert.equal(isAgentProviderSessionUsable(delivered.session), true);
  } finally {
    await delivered.dispose();
  }
  const uncertain = await startedSession(UNCERTAIN);
  try {
    assert.equal(isAgentProviderSessionUsable(uncertain.session), true);
    assert.equal((await uncertain.steer()).status, "delivery_uncertain");
    assert.equal(isAgentProviderSessionUsable(uncertain.session), false);
  } finally {
    await uncertain.dispose();
  }
});

test("a validated session whose turn the caller returned early, or that closed, can take no new work", async () => {
  const returned = await startedSession();
  try {
    await returned.iterator.return?.();
    assert.equal(isAgentProviderSessionUsable(returned.session), false);
  } finally {
    await returned.dispose();
  }
  const closed = await startedSession();
  await closed.dispose();
  assert.equal(isAgentProviderSessionUsable(closed.session), false);
});
