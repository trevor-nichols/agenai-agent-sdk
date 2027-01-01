// ------------------------------------------------------------------------------------------------
//                structuredOutput.test.ts - Session output admission and lifetime - Dependencies: runtime fake
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import type { AgentStructuredOutputRequest } from "@agen-ai/agent-protocol";
import type { AgentProviderOutput } from "@agen-ai/agent-runtime";

import { createInMemoryAgentSessionStore } from "../src/index.js";
import { approveOnce, cwd, fakeCapabilities, fakeHost, settle } from "./fixtures.js";

function outputRequest() {
  return {
    kind: "json_schema",
    schema: {
      type: "object", properties: { title: { type: "string", description: "Private title schema" } },
      required: ["title"], additionalProperties: false,
    },
  } satisfies AgentStructuredOutputRequest;
}

function capabilities(scope = "session", maxSchemaBytes = 16_384, maxOutputBytes = 16_384) {
  const { turns } = fakeCapabilities({});
  return fakeCapabilities({ turns: { ...turns, structuredOutput: {
    kind: "supported", mechanism: "native", schemaProfile: "agenai.output-schema.v1", scope,
    maxSchemaBytes, maxOutputBytes, resume: false, branch: false,
  } } });
}

const invalid = { code: "agent_host_configuration_invalid" };
const expired = { code: "agent_host_session_expired" };
const parts = [{ type: "text", text: "Title" }] as const;

test("a native session receives the opening snapshot and only validated terminal output reaches run", async () => {
  const store = createInMemoryAgentSessionStore();
  const received: (AgentStructuredOutputRequest | undefined)[] = [];
  const { host, instanceId, fake } = await fakeHost({
    store, fake: { capabilities: capabilities() },
    driver: (provider) => ({ ...provider.driver, async materialize(definition) {
      const instance = await provider.driver.materialize(definition);
      return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
        received.push(input.output);
        const session = await instance.adapter.createSession(input);
        return { ...session, startTurn(turnInput) {
          assert.equal("output" in turnInput, false);
          const execution = session.startTurn(turnInput);
          return { ...execution, outputs: (async function* (): AsyncGenerator<AgentProviderOutput> {
            for await (const output of execution.outputs) {
              if (output.kind !== "event" || output.event.type !== "turn.completed" || output.event.payload.outcome !== "completed") yield output;
              else yield { ...output, event: { ...output.event, payload: { ...output.event.payload,
                structuredOutput: { kind: "json", value: { title: provider.snapshot().turnIds.length === 1 ? "Private result" : 1 } },
              } } };
            }
          })() };
        } };
      } } };
    } }),
  });
  const output = outputRequest();
  const opening = host.openSession({ instanceId, cwd, output });
  output.schema.properties.title.description = "Changed";
  output.schema.required.length = 0;
  const session = await opening;
  assert.deepEqual(received, [outputRequest()]);
  assert.ok(Object.isFrozen(received[0]?.schema.properties.title));
  assert.equal(session.steer, undefined);
  assert.equal(session.branch, undefined);
  await assert.rejects(host.resumeSession(session.sessionId), expired);
  await assert.rejects(session.run({ parts, output: outputRequest() }), invalid);
  const override = Object.defineProperty({ parts }, "output", { value: undefined });
  await assert.rejects(session.stream(override)[Symbol.asyncIterator]().next(), invalid);
  assert.deepEqual(fake.snapshot().turnIds, []);
  const result = await session.run("Title", { onRequest: approveOnce });
  assert.deepEqual(result.structuredOutput, { kind: "json", value: { title: "Private result" } });
  const mismatch = await session.run({ parts }, { onRequest: approveOnce });
  const unavailable = mismatch.structuredOutput;
  assert.ok(unavailable && typeof unavailable === "object" && "kind" in unavailable && "reason" in unavailable);
  assert.equal(unavailable.kind, "unavailable");
  assert.equal(unavailable.reason, "schema_mismatch");
  assert.equal(fake.snapshot().turnIds.length, 2);
  const record = await store.load(session.sessionId);
  assert.equal(record?.resumable, false);
  assert.doesNotMatch(JSON.stringify(record), /Private result|Private title schema|json_schema/);
  await host.dispose();
  assert.equal(await store.load(session.sessionId), null);
});

test("unsupported, turn-only and over-budget schemas fail before session creation", async () => {
  for (const caps of [fakeCapabilities({}), capabilities("turn"), capabilities("session", 50), capabilities("session", 16_384, 2)]) {
    const { host, instanceId, fake } = await fakeHost({ fake: { capabilities: caps } });
    await assert.rejects(host.openSession({ instanceId, cwd, output: outputRequest() }), invalid);
    assert.deepEqual(fake.snapshot().createdSessionIds, []);
    await host.dispose();
  }
});

test("invalid requests never invoke a schema getter or consume a slot or session id", async () => {
  const store = createInMemoryAgentSessionStore();
  const { host, instanceId, fake } = await fakeHost({ store, fake: { capabilities: capabilities() }, limits: { maxLiveSessions: 1 } });
  let read = false;
  const getter = Object.defineProperty(outputRequest(), "schema", { get() { read = true; return outputRequest().schema; } });
  const malformed = outputRequest();
  malformed.schema.required.length = 0;
  const sessionId = "session:free";
  for (const output of [getter, malformed, { ...outputRequest(), extra: true }]) {
    await assert.rejects(host.openSession({ instanceId, cwd, sessionId, output }), invalid);
  }
  assert.equal(read, false);
  assert.deepEqual(fake.snapshot().createdSessionIds, []);
  const ordinary = await host.openSession({ instanceId, cwd, sessionId });
  assert.ok(ordinary.steer && ordinary.branch);
  assert.equal(Object.hasOwn((await store.load(sessionId))!, "resumable"), false);
  await host.dispose();
  assert.ok(await store.load(sessionId));
});

test("parked and stored session bindings never resume without their schema", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const store = createInMemoryAgentSessionStore();
  const { host, instanceId, fake } = await fakeHost({ store, fake: { capabilities: capabilities() }, limits: { idleTtlMs: 1_000 } });
  const session = await host.openSession({ instanceId, cwd, output: outputRequest() });
  const record = await store.load(session.sessionId);
  assert.ok(record);
  t.mock.timers.tick(1_000);
  await settle();
  assert.equal(fake.snapshot().closeCounts[session.sessionId], 1);
  await assert.rejects(session.run("Too late"), expired);
  await assert.rejects(host.resumeSession(session.sessionId), expired);
  assert.deepEqual(fake.snapshot().resumedSessionIds, []);
  assert.deepEqual(await store.load(session.sessionId), record);
  await session.close();
  assert.equal(await store.load(session.sessionId), null);
  await host.dispose();

  // A process stopped before disposal can leave this record behind.
  await store.save(record, null);
  const replacement = await fakeHost({ store, fake: { capabilities: capabilities() } });
  await assert.rejects(replacement.host.resumeSession(session.sessionId), expired);
  assert.deepEqual(replacement.fake.snapshot().resumedSessionIds, []);
  assert.deepEqual(await store.load(session.sessionId), record);
  await replacement.host.dispose();
});
