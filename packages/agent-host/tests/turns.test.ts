// ------------------------------------------------------------------------------------------------
//                turns.test.ts - Turn events, backpressure, streaming and single active turn
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import type { AgentEvent, AgentRequest } from "@agen-ai/agent-protocol";
import type { AgentProviderOutput } from "@agen-ai/agent-runtime";

import { AgentHostError, type AgentHostLimits } from "../src/index.js";
import { approveOnce, countingDriver, cwd, eventTypes, fakeHost, settle } from "./fixtures.js";

const FAKE_TURN = [
  "turn.started", "item.started", "content.delta", "request.opened",
  "turn.state_changed:waiting_for_request", "turn.state_changed:running", "turn.completed",
];

test("run delivers every output and event in provider order and resolves with the terminal outcome", async () => {
  const { host, instanceId } = await fakeHost();
  const session = await host.openSession({ instanceId, cwd });
  const events: AgentEvent[] = [];
  const outputs: AgentProviderOutput[] = [];
  const result = await session.run("Exercise the fake.", {
    onEvent: (event) => { events.push(event); },
    onOutput: (output) => { outputs.push(output); },
    onRequest: approveOnce,
  });
  assert.deepEqual(eventTypes(events), FAKE_TURN);
  assert.deepEqual(outputs.map((output) => output.kind === "event" ? output.event : output), events);
  assert.deepEqual(result, { turnId: events[0]!.turnId, outcome: "completed", reason: "Fake provider completed.",
    structuredOutput: { kind: "not_requested" } });
  await host.dispose();
});

test("the host reads the next provider output only after onEvent settles", async () => {
  const pulled = { count: 0 };
  const { host, instanceId } = await fakeHost({ driver: (fake) => countingDriver(fake, pulled) });
  const session = await host.openSession({ instanceId, cwd });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const running = session.run("Hold the first event.", {
    onEvent: (event) => event.type === "turn.started" ? held : undefined,
    onRequest: approveOnce,
  });
  await settle();
  assert.equal(pulled.count, 1);
  release();
  assert.equal((await running).outcome, "completed");
  assert.equal(pulled.count, FAKE_TURN.length);
  await host.dispose();
});

test("stream yields the same events as run", async () => {
  const { host, instanceId } = await fakeHost();
  const session = await host.openSession({ instanceId, cwd });
  const streamed: AgentEvent[] = [];
  for await (const event of session.stream("Stream the fake.", { onRequest: approveOnce })) streamed.push(event);
  const ran: AgentEvent[] = [];
  await session.run("Run the fake.", { onEvent: (event) => { ran.push(event); }, onRequest: approveOnce });
  assert.deepEqual(eventTypes(streamed), eventTypes(ran));
  assert.equal(streamed.at(-1)?.type, "turn.completed");
  await host.dispose();
});

test("usage summarizes the provider's authoritative view across the session's turns", async () => {
  const { host, instanceId } = await fakeHost({ fake: { tokenUsage: true } });
  const session = await host.openSession({ instanceId, cwd });
  assert.equal(session.usage(), null);
  await session.run("First.", { onRequest: async () => null });
  await session.run("Second.", { onRequest: async () => null });
  const usage = session.usage();
  assert.deepEqual([usage?.viewId, usage?.total.counters.inputTokens, usage?.total.counters.outputTokens],
    ["fake-turn-usage", { kind: "exact", value: 24 }, { kind: "exact", value: 8 }]);
  await host.dispose();
});

test("a second run on a session with a running turn is refused", async () => {
  const { host, instanceId } = await fakeHost();
  const session = await host.openSession({ instanceId, cwd });
  let answer!: (request: AgentRequest) => void;
  const asked = new Promise<AgentRequest>((resolve) => { answer = resolve; });
  const first = session.run("Wait for an answer.", { onRequest: (request) => { answer(request); return new Promise(() => undefined); } });
  await asked;
  await assert.rejects(session.run("Too soon."), (error: unknown) => error instanceof AgentHostError && error.code === "agent_host_turn_active");
  await session.interrupt();
  assert.equal((await first).outcome, "canceled");
  await host.dispose();
});

/** A host whose provider answers an interruption `accepted` and confirms it only on the turn's next pull. */
async function acceptedInterruptionHost(limits?: AgentHostLimits) {
  return fakeHost({ ...(limits === undefined ? {} : { limits }), driver: (fake) => ({ ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
      const session = await instance.adapter.createSession(input);
      const { interruption } = session;
      if (interruption.kind !== "supported") throw new Error("The fake interrupts.");
      return { ...session, interruption: { kind: "supported", async interruptTurn(interrupt) {
        await interruption.interruptTurn(interrupt);
        return { status: "accepted" };
      } } };
    } } };
  } }) });
}

/** Runs a turn whose `turn.started` callback awaits `interrupt()`, which only the interruption bound can end. */
async function interruptFromCallback(t: TestContext, boundMs: number, limits?: AgentHostLimits) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { host, instanceId } = await acceptedInterruptionHost(limits);
  const session = await host.openSession({ instanceId, cwd });
  let interrupted = false;
  const running = session.run("Interrupt me.", { onRequest: async () => null, onEvent: async (event) => {
    if (event.type !== "turn.started") return;
    await session.interrupt();
    interrupted = true;
  } }).then(() => "settled", () => "settled");
  for (let tick = 0; tick < 20; tick += 1) await settle();
  assert.equal(interrupted, false, "the interruption waits for confirmation the callback holds");
  t.mock.timers.tick(boundMs - 1);
  for (let tick = 0; tick < 20; tick += 1) await settle();
  assert.equal(interrupted, false, "the interruption ended before its bound");
  t.mock.timers.tick(1);
  for (let tick = 0; tick < 40 && !interrupted; tick += 1) await settle();
  assert.equal(interrupted, true, "the interruption never reached its bound");
  assert.equal(await running, "settled");
  await host.dispose();
}

test("an accepted interruption awaited inside onEvent closes natively at the default 30-second interruption bound", async (t) => {
  await interruptFromCallback(t, 30_000);
});

test("limits.interruptTimeoutMs bounds an unconfirmed interruption ahead of the request deadline", async (t) => {
  await interruptFromCallback(t, 1_000, { requestTimeoutMs: 60_000, interruptTimeoutMs: 1_000 });
});
