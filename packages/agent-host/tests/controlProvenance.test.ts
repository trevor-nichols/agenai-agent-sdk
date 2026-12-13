// ------------------------------------------------------------------------------------------------
//                controlProvenance.test.ts - A control is settled, refused before dispatch, or uncertain, never guessed
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { createAgentEventOutput, type AgentProviderDriver, type AgentProviderOutput, type AgentProviderSession } from "@agen-ai/agent-runtime";
import type { FakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, AgentHostError } from "../src/index.js";
import { approveOnce, cwd, fakeHost, settle } from "./fixtures.js";
import { gate } from "./support/scriptedSignIn.js";

/** The fake with each session's members changed; `closed` settles once a native close of that session succeeds. */
function withSession(fake: FakeAgentProvider, change: (session: AgentProviderSession, closed: Promise<void>) => Partial<AgentProviderSession>)
  : AgentProviderDriver {
  return { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
      const session = await instance.adapter.createSession(input);
      const closed = gate();
      const changed = change(session, closed.opened);
      return { ...session, ...changed, async close(closeInput) {
        await (changed.close ?? session.close)(closeInput);
        closed.open();
      } };
    } } };
  } };
}

const outcomeOf = (work: Promise<unknown>) => work.then(() => "resolved", (error: unknown) => error instanceof AgentHostError ? error.code : "foreign");

test("an interruption the harness refuses inside onEvent rejects at once, while the turn still owns the request's fallback cancel", async () => {
  const cancelEntered = gate();
  const { host, instanceId } = await fakeHost({ driver: (fake) => withSession(fake, (session, closed) => ({
    interruption: { kind: "supported", async interruptTurn() {
      return { status: "failed", error: { category: "provider", code: "fake_interrupt_refused", message: "No.", recovery: { kind: "none" } } };
    } },
    startTurn(turnInput) {
      const execution = session.startTurn(turnInput);
      return { ...execution, async resolveRequest(resolution) {
        if (resolution.resolution.disposition !== "canceled") return execution.resolveRequest(resolution);
        cancelEntered.open();
        await closed;
        return { status: "delivered" };
      } };
    },
  })) });
  const session = await host.openSession({ instanceId, cwd });
  let interruption: string | undefined;
  let runSettled = false;
  const running = session.run("Hold the approval.", {
    onRequest: (_, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true })),
    onEvent: async (event) => { if (event.type === "request.opened") interruption = await outcomeOf(session.interrupt()); },
  }).finally(() => { runSettled = true; }).catch(() => undefined);
  for (let tick = 0; tick < 10 && interruption === undefined; tick += 1) await settle();
  assert.equal(interruption, "agent_host_provider_failed", "the refusal reaches the callback without waiting on the request's cleanup");
  await cancelEntered.opened;
  await settle();
  assert.equal(runSettled, false, "the turn still owns the fallback cancel");
  await session.close();
  await running;
  await host.dispose();
});

test("steering the runtime refuses before dispatch, beside an open approval, is rejected and leaves the session open", async () => {
  const { fake, host, instanceId } = await fakeHost();
  const session = await host.openSession({ instanceId, cwd });
  let steering: string | undefined;
  const result = await session.run("Steer while asked.", { async onRequest(request) {
    steering = (await session.steer!("Also this.")).status;
    return approveOnce(request);
  } });
  assert.deepEqual([steering, result.outcome], ["rejected", "completed"]);
  assert.deepEqual(fake.snapshot().steeringInputs, []);
  assert.equal(fake.snapshot().closeCounts[session.sessionId] ?? 0, 0, "a refusal before dispatch leaves no effect to fence");
  assert.equal((await session.run("Again.", { onRequest: approveOnce })).outcome, "completed");
  await host.dispose();
});

test("an interruption awaited from turn.completed settles at once without reaching the harness or closing the session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { fake, host, instanceId } = await fakeHost();
  const session = await host.openSession({ instanceId, cwd });
  let interruption: string | undefined;
  const running = outcomeOf(session.run("Finish first.", { onRequest: approveOnce, onEvent: async (event) => {
    if (event.type === "turn.completed") interruption = await outcomeOf(session.interrupt());
  } }));
  for (let tick = 0; tick < 10 && interruption === undefined; tick += 1) await settle();
  const settledAtOnce = interruption;
  t.mock.timers.tick(30_000);
  assert.equal(settledAtOnce, "resolved");
  assert.equal(await running, "resolved");
  assert.deepEqual(fake.snapshot().interruptedTurnIds, []);
  assert.equal(fake.snapshot().closeCounts[session.sessionId] ?? 0, 0);
  t.mock.timers.reset();
  await host.dispose();
});

test("a turn that completes while the fallback cancel of a refused interruption is in flight settles only after that cancel", async () => {
  const cancelEntered = gate();
  const releaseCancel = gate();
  const { host, instanceId } = await fakeHost({ driver: (fake) => withSession(fake, (session) => ({
    interruption: { kind: "supported", async interruptTurn() {
      return { status: "failed", error: { category: "provider", code: "fake_interrupt_refused", message: "No.", recovery: { kind: "none" } } };
    } },
    startTurn(turnInput) {
      const execution = session.startTurn(turnInput);
      let sessionId = "";
      const outputs = (async function* (): AsyncGenerator<AgentProviderOutput> {
        for await (const output of execution.outputs) {
          if (output.kind === "event") sessionId = output.event.sessionId;
          yield output;
          if (output.kind === "event" && output.event.type === "turn.state_changed" && output.event.payload.state === "waiting_for_request") break;
        }
        await cancelEntered.opened;
        yield createAgentEventOutput({ protocolVersion: 14, sessionId, turnId: turnInput.turnId,
          occurredAt: new Date().toISOString(), type: "turn.completed",
          payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed", reason: "The harness finished anyway." } });
      })();
      return { ...execution, outputs, async resolveRequest(resolution) {
        if (resolution.resolution.disposition !== "canceled") return execution.resolveRequest(resolution);
        cancelEntered.open();
        await releaseCancel.opened;
        return { status: "delivered" };
      } };
    },
  })) });
  const session = await host.openSession({ instanceId, cwd });
  let runSettled = false;
  const running = outcomeOf(session.run("Finish beside the cancel.", {
    onRequest: (_, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true })),
    onEvent: async (event) => { if (event.type === "request.opened") await session.interrupt().catch(() => undefined); },
  }).finally(() => { runSettled = true; }));
  await cancelEntered.opened;
  await settle();
  assert.equal(runSettled, false, "the completed turn still owns the cancel in flight");
  releaseCancel.open();
  assert.equal(await running, "resolved");
  await host.dispose();
});

test("an interruption the runtime refuses before dispatch, after an uncertain steer, rejects at once and reaches no harness", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { fake, host, instanceId } = await fakeHost({ fake: { steeringResult: { status: "delivery_uncertain",
    error: { category: "provider", code: "fake_steer_unknown", message: "Unknown.", recovery: { kind: "none" } } } } });
  const session = await host.openSession({ instanceId, cwd });
  let interruption: string | undefined;
  let steering: string | undefined;
  const running = outcomeOf(session.run("Steer, then interrupt.", { onRequest: approveOnce, async onEvent(event) {
    if (event.type !== "item.started") return;
    steering = (await session.steer!("Also this.")).status;
    interruption = await outcomeOf(session.interrupt());
  } }));
  for (let tick = 0; tick < 10 && interruption === undefined; tick += 1) await settle();
  const settledAtOnce = interruption;
  t.mock.timers.tick(30_000);
  await running;
  assert.deepEqual([steering, settledAtOnce], ["delivery_uncertain", "agent_host_provider_failed"]);
  assert.deepEqual(fake.snapshot().interruptedTurnIds, []);
  t.mock.timers.reset();
  await host.dispose();
});

/** The fake's session with its native close failing `failures` times, and every close counted. */
function failingCloses(fake: FakeAgentProvider, failures: number, change: (session: AgentProviderSession, closed: Promise<void>) => Partial<AgentProviderSession>) {
  const counted = { closes: 0 };
  const driver = withSession(fake, (session, closed) => ({ ...change(session, closed), async close(closeInput) {
    counted.closes += 1;
    if (counted.closes <= failures) throw new Error("The native session is still live.");
    await session.close(closeInput);
  } }));
  return { driver, counted };
}

test("a turn broken by the application's failed close exposes that close's owner, and only its retry closes again", async () => {
  const steerEntered = gate();
  let counted = { closes: 0 };
  const { host, instanceId } = await fakeHost({ driver: (fake) => {
    const failing = failingCloses(fake, 1, (_session, closed) => ({ steering: { kind: "supported", async steerTurn() {
      steerEntered.open();
      await closed;
      return { status: "delivered" };
    } } }));
    counted = failing.counted;
    return failing.driver;
  } });
  const session = await host.openSession({ instanceId, cwd });
  let runError: unknown;
  const running = session.run("Steer, then close.", { onRequest: approveOnce, async onEvent(event) {
    if (event.type === "turn.started") void session.steer!("Held until the session closes.").catch(() => undefined);
  } }).catch((error: unknown) => { runError = error; });
  await steerEntered.opened;
  assert.ok(await session.close().then(() => null, (error: unknown) => error) instanceof AgentHostCleanupError);
  for (let tick = 0; tick < 10 && runError === undefined; tick += 1) await settle();
  assert.ok(runError instanceof AgentHostCleanupError, "the run exposes the failed close's owner at once");
  assert.equal(counted.closes, 1, "no native close beside the failed one, and none the host sends itself after it");
  await runError.retryCleanup();
  assert.equal(counted.closes, 2);
  await running;
  await host.dispose();
});
