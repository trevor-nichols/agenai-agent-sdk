// ------------------------------------------------------------------------------------------------
//                ownership.test.ts - Session, capacity and record ownership across failures and disposal
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { createAgentProviderSessionCleanupError, type AgentProviderDriver } from "@agen-ai/agent-runtime";
import { createFakeAgentProvider, type FakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import {
  AgentHostCleanupError,
  AgentHostError,
  createAgentHost,
  createInMemoryAgentSessionStore,
  type AgentHostSessionRecord,
} from "../src/index.js";
import { cwd, settle } from "./fixtures.js";

const hostError = (code: string) => (error: unknown) => error instanceof AgentHostError && error.code === code;

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

function wrapSessions(fake: FakeAgentProvider, wrap: {
  create?: (opening: Readonly<{ providerKey: FakeAgentProvider["definition"]["providerKey"]; input: object }>, open: () => Promise<unknown>) => Promise<unknown>;
  close?: (close: () => Promise<void>) => Promise<void>;
  resumed?: () => void;
}): AgentProviderDriver {
  return { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    const withClose = <Session extends { close: (input: never) => unknown }>(session: Session): Session => ({ ...session,
      close: (input: never) => (wrap.close ?? ((close) => close()))(async () => { await session.close(input); }) });
    const resumption = instance.adapter.resumption;
    return { ...instance, adapter: { ...instance.adapter,
      async createSession(input) {
        const open = async () => withClose(await instance.adapter.createSession(input));
        return (wrap.create === undefined ? open() : wrap.create({ providerKey: definition.providerKey, input }, open)) as ReturnType<typeof open>;
      },
      resumption: resumption.kind !== "supported" ? resumption : { kind: "supported" as const, async resumeSession(input) {
        wrap.resumed?.();
        return withClose(await resumption.resumeSession(input));
      } },
    } };
  } };
}

// ------------------------------------------------------------------------------------------------
//                Disposal, Parking and Failed Openings
// ------------------------------------------------------------------------------------------------

test("dispose waits for an in-flight opening, then closes its native session and removes its record", async () => {
  const fake = createFakeAgentProvider();
  const inner = createInMemoryAgentSessionStore();
  const saving = gate();
  const store = { ...inner, save: async (record: AgentHostSessionRecord, expectedOwner: string | null) => {
    await saving.opened;
    await inner.save(record, expectedOwner);
  } };
  const host = await createAgentHost({ drivers: [fake.driver], instances: [fake.definition], store });
  const opening = host.openSession({ instanceId: fake.definition.instanceId, cwd, sessionId: "owned:opening" });
  opening.catch(() => undefined);
  await settle();
  let disposed = false;
  const disposal = host.dispose().then(() => { disposed = true; });
  await settle();
  assert.equal(disposed, false, "Disposal must wait for the opening it does not yet own.");
  saving.open();
  await disposal;
  await assert.rejects(opening, hostError("agent_host_disposed"));
  assert.deepEqual(fake.snapshot().closeCounts, { "owned:opening": 1 });
  assert.equal(await inner.load("owned:opening"), null);
});

test("a turn after idle parking resumes only after the parked session's native close settles", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = createFakeAgentProvider();
  const events: string[] = [];
  const closing = gate();
  let closes = 0;
  const driver = wrapSessions(fake, {
    close: async (close) => {
      closes += 1;
      events.push("close:start");
      if (closes === 1) await closing.opened;
      await close();
      events.push("close:end");
    },
    resumed: () => { events.push("resume"); },
  });
  const host = await createAgentHost({ drivers: [driver], instances: [fake.definition], limits: { idleTtlMs: 1_000 } });
  const session = await host.openSession({ instanceId: fake.definition.instanceId, cwd });
  t.mock.timers.tick(1_000);
  await settle();
  const running = session.run("After parking.", { onRequest: async () => null });
  await settle();
  assert.deepEqual(events, ["close:start"]);
  closing.open();
  assert.equal((await running).outcome, "completed");
  assert.deepEqual(events.slice(0, 3), ["close:start", "close:end", "resume"]);
  await host.dispose();
});

test("a failed opening's cleanup owner keeps its live-session slot until its native cleanup finishes", async () => {
  const fake = createFakeAgentProvider();
  let fail = true;
  let retried = 0;
  const driver = wrapSessions(fake, {
    create: async (opening, open) => {
      if (!fail) return open();
      fail = false;
      throw createAgentProviderSessionCleanupError({ providerKey: opening.providerKey, openingInput: opening.input as never,
        errors: [new Error("Native cleanup is still running.")], retryCleanup: () => { retried += 1; } });
    },
  });
  const host = await createAgentHost({ drivers: [driver], instances: [fake.definition], limits: { maxLiveSessions: 1 } });
  const failure: unknown = await host.openSession({ instanceId: fake.definition.instanceId, cwd }).catch((error: unknown) => error);
  assert.ok(failure instanceof AgentHostCleanupError);
  await assert.rejects(host.openSession({ instanceId: fake.definition.instanceId, cwd }), hostError("agent_host_capacity_exceeded"));
  await failure.retryCleanup();
  assert.equal(retried, 1);
  await host.openSession({ instanceId: fake.definition.instanceId, cwd });
  await host.dispose();
});

// ------------------------------------------------------------------------------------------------
//                Durable Records
// ------------------------------------------------------------------------------------------------

test("an explicit session id already in the store is refused and its record kept", async () => {
  const fake = createFakeAgentProvider();
  const store = createInMemoryAgentSessionStore();
  const first = await createAgentHost({ drivers: [fake.driver], instances: [fake.definition], store });
  await first.openSession({ instanceId: fake.definition.instanceId, cwd, sessionId: "owned:durable" });
  const record = await store.load("owned:durable");
  await first.dispose();
  const second = await createAgentHost({ drivers: [fake.driver], instances: [fake.definition], store });
  await assert.rejects(second.openSession({ instanceId: fake.definition.instanceId, cwd, sessionId: "owned:durable" }),
    hostError("agent_host_session_exists"));
  assert.deepEqual(await store.load("owned:durable"), record);
  assert.deepEqual(fake.snapshot().createdSessionIds, ["owned:durable"]);
  await second.dispose();
});

test("a failed opening whose record rollback fails keeps a retry owner for that rollback", async () => {
  const fake = createFakeAgentProvider();
  const inner = createInMemoryAgentSessionStore();
  let deletes = 0;
  const store = { ...inner, delete: async (sessionId: string, owner: string) => {
    deletes += 1;
    if (deletes === 1) throw new Error("The store is briefly unavailable.");
    await inner.delete(sessionId, owner);
  } };
  const opened = new Error("The harness failed after reporting its session.");
  const driver = wrapSessions(fake, { create: async (_opening, open) => {
    const session = await open() as { close: (input: { reason: "error" }) => Promise<void> };
    await session.close({ reason: "error" });
    throw opened;
  } });
  const host = await createAgentHost({ drivers: [driver], instances: [fake.definition], store });
  const failure: unknown = await host.openSession({ instanceId: fake.definition.instanceId, cwd, sessionId: "owned:rollback" })
    .catch((error: unknown) => error);
  assert.ok(failure instanceof AgentHostCleanupError);
  assert.ok(failure.errors[0] instanceof AgentHostError && failure.errors[0].code === "agent_host_provider_failed");
  assert.equal(String((failure.errors[0] as Error).message).includes(opened.message), false);
  assert.ok(await inner.load("owned:rollback"), "The record stays until its rollback succeeds.");
  await failure.retryCleanup();
  assert.equal(await inner.load("owned:rollback"), null);
  await host.dispose();
});
