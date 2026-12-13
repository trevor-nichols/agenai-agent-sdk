// ------------------------------------------------------------------------------------------------
//                providerRejectionGuards.test.ts - A provider's opaque rejection survives the runtime's classification
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentConfigurationRevisionId, parseAgentSessionId, parseAgentTurnId } from "@agen-ai/agent-protocol";

import { isAgentProviderSessionCleanupErrorFor, validateAgentProviderAdapter, type AgentProviderOutput } from "../src/index.js";
import { createFakeAgentProvider } from "../src/testing/index.js";

/** A rejection whose every `instanceof` check throws. */
const opaque = () => new Proxy(new Error("opaque"), { getPrototypeOf() { throw new Error("The classification trap."); } });

test("the opening cleanup predicate answers false for a value whose instanceof throws", () => {
  assert.equal(isAgentProviderSessionCleanupErrorFor(opaque(), {}), false);
});

test("a turn whose outputs reject with an opaque value rejects its reader with that same value", async () => {
  const fake = createFakeAgentProvider();
  const instance = await fake.driver.materialize(fake.definition);
  const rejection = opaque();
  const adapter = validateAgentProviderAdapter(instance.capabilities, { ...instance.adapter, async createSession(input) {
    const session = await instance.adapter.createSession(input);
    return { ...session, startTurn(turnInput) {
      const execution = session.startTurn(turnInput);
      return { ...execution, outputs: (async function* (): AsyncGenerator<AgentProviderOutput> {
        for await (const output of execution.outputs) {
          yield output;
          throw rejection;
        }
      })() };
    } };
  } });
  const configuration = { kind: "selected" as const, revision: parseAgentConfigurationRevisionId("opaque"), catalogRevision: 1, selections: [] };
  const session = await adapter.createSession({ sessionId: parseAgentSessionId("opaque:session"), workingDirectory: "/workspace", configuration,
    onBindingCreated() {} });
  const iterator = session.startTurn({ turnId: parseAgentTurnId("opaque:turn"), interactionMode: "default", parts: [{ type: "text", text: "test" }] })
    .outputs[Symbol.asyncIterator]();
  const read = async () => { for (let next = await iterator.next(); !next.done; next = await iterator.next()); };
  assert.equal(await read().then(() => null, (error: unknown) => error), rejection);
  await Promise.resolve(session.close({ reason: "idle" })).catch(() => undefined);
  await instance.dispose();
});

test("a turn whose provider entry throws an opaque value synchronously rejects its reader with that same value", async () => {
  const fake = createFakeAgentProvider();
  const instance = await fake.driver.materialize(fake.definition);
  const rejection = opaque();
  const adapter = validateAgentProviderAdapter(instance.capabilities, { ...instance.adapter, async createSession(input) {
    const session = await instance.adapter.createSession(input);
    return { ...session, startTurn() { throw rejection; } };
  } });
  const configuration = { kind: "selected" as const, revision: parseAgentConfigurationRevisionId("opaque-entry"), catalogRevision: 1, selections: [] };
  const session = await adapter.createSession({ sessionId: parseAgentSessionId("opaque:entry"), workingDirectory: "/workspace", configuration,
    onBindingCreated() {} });
  const entry = async () => {
    const iterator = session.startTurn({ turnId: parseAgentTurnId("opaque:entry-turn"), interactionMode: "default", parts: [{ type: "text", text: "test" }] })
      .outputs[Symbol.asyncIterator]();
    await iterator.next();
  };
  assert.equal(await entry().then(() => null, (error: unknown) => error), rejection);
  await Promise.resolve(session.close({ reason: "idle" })).catch(() => undefined);
  await instance.dispose();
});
