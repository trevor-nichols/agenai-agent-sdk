// ------------------------------------------------------------------------------------------------
//                foreignValues.test.ts - Values the host did not create: guarded reads and host-owned identity
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import type { AgentProviderDriver, AgentProviderSession } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, AgentHostError, createInMemoryAgentSessionStore, type AgentSessionStore } from "../src/index.js";
import { copyFailure, isInstance, readString } from "../src/inspection.js";
import { cwd, fakeHost } from "./fixtures.js";

const trap = (): never => { throw new Error("trap"); };
const hostile = () => new Proxy(new Error("hostile"), { getPrototypeOf: trap, get: trap, has: trap, ownKeys: trap, getOwnPropertyDescriptor: trap });
const nestedGetter = () => Object.assign(new Error("nested"), { agentError: { code: "fake", get category(): never { return trap(); } } });

test("the inspection module reads a value whose inspection throws without throwing", () => {
  assert.equal(isInstance(hostile(), Error), false);
  assert.equal(readString(hostile(), "code"), undefined);
  assert.equal(copyFailure(hostile()), undefined);
  assert.equal(copyFailure(nestedGetter().agentError), undefined);
  class InheritedCode extends Error {
    get code(): string { return trap(); }
  }
  assert.equal(readString(new InheritedCode("inherited"), "code"), undefined);
  const copied = copyFailure({ category: "provider", code: "fake_failure", message: "harness text", recovery: { kind: "retry" } });
  assert.deepEqual(copied, { category: "provider", code: "fake_failure", recovery: { kind: "retry" } });
  assert.ok(Object.isFrozen(copied) && Object.isFrozen(copied?.recovery));
});

/** The in-memory store whose chosen operation's first call rejects with `error`. */
function rejectingOnce(operation: "save" | "delete", error: unknown): AgentSessionStore {
  const inner = createInMemoryAgentSessionStore();
  let rejected = false;
  const once = () => {
    if (rejected) return;
    rejected = true;
    throw error;
  };
  return {
    load: (sessionId) => inner.load(sessionId),
    save: async (record, expectedOwner) => { if (operation === "save") once(); return inner.save(record, expectedOwner); },
    delete: async (sessionId, owner) => { if (operation === "delete") once(); return inner.delete(sessionId, owner); },
  };
}

test("a store that throws the host's own cleanup-error class gets a data-only store failure and leaves the session id free", async () => {
  const lookalike = new AgentHostCleanupError([new Error("The store failed.")], async () => { throw new Error("The store's own retry."); });
  const { host, instanceId } = await fakeHost({ store: rejectingOnce("save", lookalike) });
  await assert.rejects(host.openSession({ instanceId, cwd, sessionId: "foreign:cleanup" }), (error: unknown) => error instanceof AgentHostError
    && error.code === "agent_host_store_failed" && error.store?.name === "AgentHostCleanupError" && !("retryCleanup" in error));
  await host.openSession({ instanceId, cwd, sessionId: "foreign:cleanup" });
  await host.dispose();
});

test("a store delete that throws a host error coded superseded is a store error the host's own cleanup owner retries", async () => {
  const lookalike = new AgentHostError("agent_host_session_superseded", "The store claims another owner.");
  const store = rejectingOnce("delete", lookalike);
  const { host, instanceId } = await fakeHost({ store });
  const session = await host.openSession({ instanceId, cwd, sessionId: "foreign:superseded" });
  const owner = await session.close().then(() => null, (error: unknown) => error);
  assert.ok(owner instanceof AgentHostCleanupError);
  const [failure] = owner.errors;
  assert.ok(failure instanceof AgentHostError && failure.code === "agent_host_store_failed" && failure.store?.message === "The store claims another owner.");
  await owner.retryCleanup();
  assert.equal(await store.load("foreign:superseded"), null);
  await host.dispose();
});

test("a store rejection with another session's genuine cleanup owner becomes a store failure that fences nothing", async () => {
  const closes = new Map<string, number>();
  const failing = new Set(["foreign:a"]);
  const wrap = (session: AgentProviderSession, sessionId: string): AgentProviderSession => ({ ...session, async close(input) {
    closes.set(sessionId, (closes.get(sessionId) ?? 0) + 1);
    if (failing.has(sessionId)) throw new Error("The native close left the session live.");
    await session.close(input);
  } });
  const inner = createInMemoryAgentSessionStore();
  let smuggled: unknown;
  const store: AgentSessionStore = {
    load: async (sessionId) => {
      const rejection = sessionId === "foreign:b" ? smuggled : undefined;
      smuggled = undefined;
      if (rejection !== undefined) throw rejection;
      return inner.load(sessionId);
    },
    save: (record, expectedOwner) => inner.save(record, expectedOwner),
    delete: (sessionId, owner) => inner.delete(sessionId, owner),
  };
  const { host, instanceId } = await fakeHost({ store, driver: (fake): AgentProviderDriver => ({ ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, createSession: async (input) => wrap(await instance.adapter.createSession(input), input.sessionId) } };
  } }) });
  const a = await host.openSession({ instanceId, cwd, sessionId: "foreign:a" });
  const owner = await a.close().then(() => null, (error: unknown) => error);
  assert.ok(owner instanceof AgentHostCleanupError);
  const closesOfA = closes.get("foreign:a");
  smuggled = owner;
  await assert.rejects(host.openSession({ instanceId, cwd, sessionId: "foreign:b" }),
    (error: unknown) => error instanceof AgentHostError && error.code === "agent_host_store_failed");
  await host.openSession({ instanceId, cwd, sessionId: "foreign:b" });
  assert.equal(closes.get("foreign:a"), closesOfA, "session B's operations closed session A");
  failing.clear();
  await owner.retryCleanup();
  await host.dispose();
});

/** Every value reachable from `value` through its own properties, its prototype's getters left unread. */
function reachable(value: unknown, seen = new Set<unknown>()): unknown[] {
  if (value === null || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  return [value, ...Reflect.ownKeys(value).flatMap((key) => reachable(Reflect.get(value, key), seen))];
}

test("a store rejection that wraps another session's cleanup owner reaches the application as data only", async () => {
  const closes = new Map<string, number>();
  const failing = new Set(["foreign:wrapped-a"]);
  const inner = createInMemoryAgentSessionStore();
  let smuggled: unknown;
  const store: AgentSessionStore = {
    load: async (sessionId) => {
      const rejection = sessionId === "foreign:wrapped-b" ? smuggled : undefined;
      smuggled = undefined;
      if (rejection !== undefined) throw rejection;
      return inner.load(sessionId);
    },
    save: (record, expectedOwner) => inner.save(record, expectedOwner),
    delete: (sessionId, owner) => inner.delete(sessionId, owner),
  };
  const { host, instanceId } = await fakeHost({ store, driver: (fake): AgentProviderDriver => ({ ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
      const session = await instance.adapter.createSession(input);
      return { ...session, async close(close) {
        closes.set(input.sessionId, (closes.get(input.sessionId) ?? 0) + 1);
        if (failing.has(input.sessionId)) throw new Error("The native close left the session live.");
        await session.close(close);
      } };
    } } };
  } }) });
  const a = await host.openSession({ instanceId, cwd, sessionId: "foreign:wrapped-a" });
  const owner = await a.close().then(() => null, (error: unknown) => error);
  assert.ok(owner instanceof AgentHostCleanupError);
  failing.clear();
  smuggled = Object.assign(new Error("Store unavailable", { cause: owner }), { code: "STORE_DOWN" });
  const rejection = await host.openSession({ instanceId, cwd, sessionId: "foreign:wrapped-b" }).then(() => null, (error: unknown) => error);
  assert.ok(rejection instanceof AgentHostError && rejection.code === "agent_host_store_failed");
  assert.deepEqual(rejection.store, { name: "Error", code: "STORE_DOWN", message: "Store unavailable" });
  assert.equal(reachable(rejection).some((value) => value === smuggled || value === owner || typeof value === "function"), false);
  await host.openSession({ instanceId, cwd, sessionId: "foreign:wrapped-b" });
  assert.equal(closes.get("foreign:wrapped-a"), 1, "session B's rejection reached session A's cleanup");
  await owner.retryCleanup();
  await host.dispose();
});

test("a store rejection any part of whose inspection throws becomes a store failure with no diagnostics", async () => {
  const opaque = new Proxy(new Error("Store text"), { getPrototypeOf: trap });
  const { host, instanceId } = await fakeHost({ store: rejectingOnce("save", opaque) });
  const rejection = await host.openSession({ instanceId, cwd, sessionId: "foreign:opaque" }).then(() => null, (error: unknown) => error);
  assert.ok(rejection instanceof AgentHostError && rejection.code === "agent_host_store_failed");
  assert.deepEqual(rejection.store, {});
  await host.dispose();
});
