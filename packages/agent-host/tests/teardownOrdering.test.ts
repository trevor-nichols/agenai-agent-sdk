// ------------------------------------------------------------------------------------------------
//                teardownOrdering.test.ts - Teardown dispatched before the work it ends, and settled only on proof
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { AgentProviderAuthentication, AgentProviderDriver, AgentProviderSession, MaterializedAgentProviderInstance } from "@agen-ai/agent-runtime";
import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, createAgentHost, type AgentHost } from "../src/index.js";
import { approveOnce, cwd } from "./fixtures.js";

type Supported = Extract<AgentProviderAuthentication, { kind: "supported" }>;
const SESSION = "teardown:session";
const failure = { category: "provider", code: "teardown_refused", message: "refused", recovery: { kind: "retry" } } as const;

async function hostWith(modify: (instance: MaterializedAgentProviderInstance) => MaterializedAgentProviderInstance, limits = {}) {
  const fake = createFakeAgentProvider({ authentication: { flows: ["terminal"] } });
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) { return modify(await fake.driver.materialize(definition)); } };
  const host = await createAgentHost({ drivers: [driver], instances: [fake.definition], limits });
  return { fake, host, instanceId: fake.definition.instanceId };
}
type CreateInput = Parameters<MaterializedAgentProviderInstance["adapter"]["createSession"]>[0];
const withSession = (modify: (session: AgentProviderSession) => AgentProviderSession) => (instance: MaterializedAgentProviderInstance) =>
  ({ ...instance, adapter: { ...instance.adapter, async createSession(input: CreateInput) { return modify(await instance.adapter.createSession(input)); } } });
const withLogin = (modify: (port: Supported) => Supported) => (instance: MaterializedAgentProviderInstance) =>
  ({ ...instance, adapter: { ...instance.adapter, authentication: modify(instance.adapter.authentication as Supported) } });
const observe = <Value>(promise: Promise<Value>) => {
  const state: { status: "pending" | "fulfilled" | "rejected"; error?: unknown } = { status: "pending" };
  void promise.then(() => { state.status = "fulfilled"; }, (error: unknown) => { state.status = "rejected"; state.error = error; });
  return state;
};
async function waitingLogin(host: AgentHost, instanceId: string) {
  const { flowId } = await host.startAuthentication(instanceId, { flow: "terminal" });
  for await (const state of host.watchAuthentication(instanceId)) if (state.phase === "waiting") return flowId!;
  throw new Error("The login never waited.");
}
/** A turn that only a successful close ends: it reports its start, then waits; an interruption is accepted and leaves it running. */
const heldTurn = (closes: { count: number; failing: number; gate?: Promise<void> }) => withSession((session) => {
  const closed = Promise.withResolvers<void>();
  return { ...session,
    startTurn(input) {
      const execution = session.startTurn(input);
      return { ...execution, outputs: (async function* () {
        for await (const output of execution.outputs) {
          yield output;
          if (output.kind === "event" && output.event.type === "turn.started") return void await closed.promise;
        }
      })() };
    },
    interruption: { kind: "supported", interruptTurn: () => ({ status: "accepted" }) },
    async close(closeInput) {
      closes.count += 1;
      if (closes.count <= closes.failing) throw new Error("The native close left the session live.");
      await closes.gate;
      await session.close(closeInput);
      closed.resolve();
    },
  };
});

test("a request teardown during a public interruption that waits for its turn closes the session at once", async () => {
  const interrupted = Promise.withResolvers<void>();
  const { fake, host, instanceId } = await hostWith(withSession((session) => ({ ...session,
    interruption: { kind: "supported", interruptTurn: () => { interrupted.resolve(); return { status: "accepted" }; } },
    startTurn(input) {
      return { ...session.startTurn(input), async resolveRequest() {
        await interrupted.promise;
        return { status: "delivery_uncertain", error: failure };
      } };
    },
  })));
  const session = await host.openSession({ instanceId, cwd, sessionId: SESSION });
  const answered = Promise.withResolvers<void>();
  const run = observe(session.run("Answer, then interrupt.", { onRequest: async (request) => { answered.resolve(); return approveOnce(request); } }));
  await answered.promise;
  await delay(10);
  const interrupt = observe(session.interrupt());
  await delay(200);
  assert.deepEqual([run.status, interrupt.status, fake.snapshot().closeCounts[SESSION]], ["rejected", "fulfilled", 1]);
  await host.dispose();
});

test("a fence's retry cancels natively and ends the flow, and input queued behind the unsettled one never reaches the harness", async () => {
  let inputs = 0;
  const canceled = Promise.withResolvers<void>();
  const { host, instanceId } = await hostWith(withLogin((port) => ({ ...port,
    /** A login that reports nothing once canceled: only its abort ends it. */
    async *start(input) {
      for await (const output of port.start(input)) {
        yield output;
        if (output.kind === "authentication" && output.progress.status === "awaiting_user") break;
      }
      await new Promise<void>((resolve) => input.signal?.addEventListener("abort", () => resolve(), { once: true }));
    },
    async respond() {
      inputs += 1;
      if (inputs === 1) return { status: "accepted" };
      await canceled.promise;
      return { status: "failed", error: failure };
    },
    async cancel(input) { canceled.resolve(); return port.cancel(input); },
  })));
  const flowId = await waitingLogin(host, instanceId);
  const first = await host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data: "one" } }).catch((error: unknown) => error);
  assert.ok(first instanceof AgentHostCleanupError);
  const second = observe(host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data: "two" } }));
  await delay(10);
  const retry = observe(first.retryCleanup());
  await delay(100);
  assert.deepEqual([retry.status, second.status, second.error === first], ["fulfilled", "rejected", true]);
  const third = await host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data: "three" } }).catch((error: unknown) => error);
  assert.deepEqual([(await host.getAuthentication(instanceId)).phase, (third as { code?: string }).code, inputs],
    ["canceled", "agent_host_authentication_flow_unknown", 1], "A retry that cancels the active flow ends it, so no input follows its cancel.");
  await host.dispose();
});

test("an input whose receipt arrives after a definitive cancel of its attempt is settled by that cancel", async () => {
  const cancels: string[] = [];
  const canceled = Promise.withResolvers<void>();
  const { host, instanceId } = await hostWith(withLogin((port) => ({ ...port,
    async respond() { await canceled.promise; await delay(5); return { status: "accepted" }; },
    async cancel(input) { cancels.push(input.attemptId); const receipt = await port.cancel(input); canceled.resolve(); return receipt; },
  })));
  const flowId = await waitingLogin(host, instanceId);
  const responding = host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data: "late" } }).catch((error: unknown) => error);
  await delay(10);
  await host.cancelAuthentication(instanceId, flowId);
  const rejected = await responding;
  assert.ok(!(rejected instanceof AgentHostCleanupError) && (rejected as { code?: string }).code === "agent_host_authentication_failed");
  await host.dispose();
  assert.deepEqual(cancels, [flowId]);
});

test("disposal joins a login cancel already in flight past an input, and a sign-out confirmation, instead of sending another", async () => {
  const cancels: string[] = [];
  const confirmations: string[] = [];
  const release = Promise.withResolvers<void>();
  let signOuts = 0;
  const { host, instanceId } = await hostWith(withLogin((port) => ({ ...port,
    async respond() { await release.promise; return { status: "failed", error: failure }; },
    async cancel(input) { cancels.push(input.attemptId); await release.promise; return port.cancel(input); },
  })));
  const flowId = await waitingLogin(host, instanceId);
  const responding = observe(host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data: "held" } }));
  await delay(10);
  const canceling = observe(host.cancelAuthentication(instanceId, flowId));
  await delay(10);
  const disposal = observe(host.dispose());
  await delay(50);
  assert.deepEqual([cancels.length, disposal.status], [1, "pending"]);
  release.resolve();
  await delay(50);
  assert.deepEqual([cancels.length, disposal.status, canceling.status, responding.status], [1, "fulfilled", "fulfilled", "rejected"]);

  const confirming = Promise.withResolvers<void>();
  const { host: other, instanceId: otherId } = await hostWith(withLogin((port) => ({ ...port,
    async signOut(input) {
      signOuts += 1;
      if (signOuts === 1) return { status: "accepted" };
      confirmations.push("confirmation");
      await confirming.promise;
      return port.signOut!(input);
    },
  })));
  assert.ok(await other.signOut(otherId).catch((error: unknown) => error) instanceof AgentHostCleanupError);
  const confirmation = observe(other.signOut(otherId));
  await delay(10);
  const otherDisposal = observe(other.dispose());
  await delay(20);
  confirming.resolve();
  await delay(50);
  assert.deepEqual([confirmations.length, confirmation.status, otherDisposal.status], [1, "fulfilled", "fulfilled"]);
});

test("a session closing after its turn broke is not handed out again until its close settles", async () => {
  const gate = Promise.withResolvers<void>();
  const closes = { count: 0, failing: 1, gate: gate.promise };
  const { host, instanceId } = await hostWith(withSession((session) => ({ ...session,
    startTurn(input) {
      const execution = session.startTurn(input);
      return { ...execution, outputs: (async function* () {
        for await (const output of execution.outputs) {
          yield output;
          throw new Error("The native turn failed.");
        }
      })() };
    },
    async close(closeInput) {
      closes.count += 1;
      if (closes.count <= closes.failing) throw new Error("The native close left the session live.");
      await closes.gate;
      await session.close(closeInput);
    },
  })));
  const session = await host.openSession({ instanceId, cwd, sessionId: SESSION });
  const run = observe(session.run("Fail."));
  await delay(50);
  assert.equal(closes.count, 2);
  assert.equal(await host.resumeSession(SESSION).then(() => "handed out", () => "refused"), "refused");
  gate.resolve();
  await delay(20);
  assert.equal(run.status, "rejected");
  await host.dispose();
});

test("an interruption the harness only accepted settles only once a close succeeds, and is bounded by the request deadline", async (t) => {
  await t.test("the reader the runtime abandoned on a failed close proves nothing, and only the close's owner closes again", async () => {
    const gate = Promise.withResolvers<void>();
    const closes = { count: 0, failing: 2, gate: gate.promise };
    const { host, instanceId } = await hostWith(heldTurn(closes));
    const session = await host.openSession({ instanceId, cwd, sessionId: SESSION });
    void session.run("Hold.").catch(() => undefined);
    await delay(20);
    const interrupt = observe(session.interrupt());
    await delay(20);
    const closing = observe(session.close());
    await delay(50);
    assert.deepEqual([closes.count, interrupt.status, closing.status], [1, "rejected", "rejected"]);
    assert.ok(interrupt.error instanceof AgentHostCleanupError && closing.error instanceof AgentHostCleanupError);
    const owner = closing.error;
    await owner.retryCleanup().catch(() => undefined);
    const retry = observe(owner.retryCleanup());
    await delay(20);
    assert.deepEqual([closes.count, retry.status], [3, "pending"]);
    gate.resolve();
    await delay(20);
    assert.equal(retry.status, "fulfilled");
    await host.dispose();
  });
  for (const failing of [0, 1]) {
    await t.test(failing === 0 ? "it closes once the deadline passes" : "a close that fails rejects with a cleanup owner", async () => {
      const closes = { count: 0, failing };
      const { fake, host, instanceId } = await hostWith(heldTurn(closes), { requestTimeoutMs: 30 });
      const session = await host.openSession({ instanceId, cwd, sessionId: SESSION });
      void session.run("Hold.").catch(() => undefined);
      await delay(20);
      const interrupt = observe(session.interrupt());
      await delay(150);
      assert.equal(interrupt.status, failing === 0 ? "fulfilled" : "rejected");
      if (failing === 1) {
        assert.ok(interrupt.error instanceof AgentHostCleanupError);
        await interrupt.error.retryCleanup();
      }
      assert.equal(fake.snapshot().closeCounts[SESSION], 1);
      await host.dispose();
    });
  }
});
