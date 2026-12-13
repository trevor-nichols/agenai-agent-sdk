// ------------------------------------------------------------------------------------------------
//                requests.test.ts - Request routing and the harness's own cancel for unanswered requests
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { setTimeout as delay } from "node:timers/promises";

import type { AgentEvent, AgentRequest } from "@agen-ai/agent-protocol";
import type { AgentProviderDriver } from "@agen-ai/agent-runtime";
import type { FakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostError, type AgentHostTurnHandlers } from "../src/index.js";
import { cwd, fakeHost } from "./fixtures.js";

const REFUSED = { category: "provider", code: "fake_cancel_refused", message: "The fake refused the cancel.", recovery: { kind: "none" } } as const;

/** A provider whose resolver never accepts an answer, as a harness that refuses its own cancel would. */
function refusingResolutions(fake: FakeAgentProvider, receipt: "rejected" | "delivery_uncertain"): AgentProviderDriver {
  return { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
      const session = await instance.adapter.createSession(input);
      return { ...session, startTurn(turnInput) {
        const execution = session.startTurn(turnInput);
        return { ...execution, resolveRequest: async () => receipt === "rejected"
          ? { status: "rejected" as const, requestState: "pending" as const, error: REFUSED }
          : { status: "delivery_uncertain" as const, error: REFUSED } };
      } };
    } } };
  } };
}

test("the fake's own options reach onRequest and the selected option reaches the fake", async () => {
  const { fake, host, instanceId } = await fakeHost();
  const session = await host.openSession({ instanceId, cwd });
  let offered: readonly string[] = [];
  const result = await session.run("Ask for approval.", {
    onRequest: async (request) => {
      if (request.requestKind !== "approval") throw new TypeError("Expected an approval.");
      offered = request.options.map((option) => option.optionId);
      return { requestKind: "approval", requestId: request.requestId, disposition: "selected", optionId: request.options[1]!.optionId };
    },
  });
  assert.deepEqual(offered, ["approval:allow-once", "approval:deny-once"]);
  assert.deepEqual(fake.snapshot().resolutions.map((resolution) =>
    resolution.disposition === "selected" && resolution.requestKind === "approval" ? resolution.optionId : resolution.disposition),
  ["approval:deny-once"]);
  assert.equal(result.outcome, "completed");
  await host.dispose();
});

test("an unanswered request receives the harness's own cancel and the turn still completes", async (t) => {
  const timedOutSignals: AbortSignal[] = [];
  const cases: readonly [string, AgentHostTurnHandlers | undefined, number | undefined][] = [
    ["no handler", undefined, undefined],
    ["a null answer", { onRequest: async () => null }, undefined],
    ["the request timeout", {
      onRequest: (_request: AgentRequest, signal: AbortSignal) => {
        timedOutSignals.push(signal);
        return new Promise(() => undefined);
      },
    }, 20],
  ];
  for (const [name, handlers, requestTimeoutMs] of cases) {
    await t.test(name, async () => {
      const { fake, host, instanceId } = await fakeHost(requestTimeoutMs === undefined ? {} : { limits: { requestTimeoutMs } });
      const session = await host.openSession({ instanceId, cwd });
      const result = await session.run("Leave the request unanswered.", handlers);
      assert.equal(result.outcome, "completed");
      assert.deepEqual(fake.snapshot().resolutions.map((resolution) => resolution.disposition), ["canceled"]);
      await host.dispose();
    });
  }
  assert.equal(timedOutSignals[0]?.aborted, true);
});

test("a throwing handler cancels the request natively and run rejects with its error after the turn ends", async () => {
  const { fake, host, instanceId } = await fakeHost();
  const session = await host.openSession({ instanceId, cwd });
  const failure = new Error("The application could not decide.");
  const events: AgentEvent[] = [];
  await assert.rejects(session.run("Fail to answer.", {
    onEvent: (event) => { events.push(event); },
    onRequest: async () => { throw failure; },
  }), (error: unknown) => error === failure);
  assert.equal(events.at(-1)?.type, "turn.completed");
  assert.deepEqual(fake.snapshot().resolutions.map((resolution) => resolution.disposition), ["canceled"]);
  assert.equal((await session.run("The session still works.", { onRequest: async () => null })).outcome, "completed");
  await host.dispose();
});

test("a request is routed and its deadline runs while onEvent still holds the request event", async () => {
  const { fake, host, instanceId } = await fakeHost({ limits: { requestTimeoutMs: 20 } });
  const session = await host.openSession({ instanceId, cwd });
  let routed = false;
  let routedWhileHeld: boolean | undefined;
  let canceledWhileHeld: boolean | undefined;
  const result = await session.run("Hold the request event.", {
    onEvent: async (event) => {
      if (event.type !== "request.opened") return;
      await delay(200);
      routedWhileHeld = routed;
      canceledWhileHeld = fake.snapshot().resolutions.some((resolution) => resolution.disposition === "canceled");
    },
    onRequest: () => { routed = true; return new Promise(() => undefined); },
  });
  assert.deepEqual([routedWhileHeld, canceledWhileHeld, result.outcome], [true, true, "completed"]);
  await host.dispose();
});

test("a native cancel the provider refuses or cannot confirm ends the turn natively instead of waiting", { timeout: 5_000 }, async (t) => {
  for (const receipt of ["rejected", "delivery_uncertain"] as const) {
    await t.test(receipt, async () => {
      const { fake, host, instanceId } = await fakeHost({ driver: (provider) => refusingResolutions(provider, receipt) });
      const session = await host.openSession({ instanceId, cwd });
      await assert.rejects(session.run("Refuse the cancel."),
        (error: unknown) => error instanceof AgentHostError && error.code === "agent_host_request_unsettled");
      assert.equal(fake.snapshot().resolutions.length, 0);
      if (receipt === "rejected") assert.equal(fake.snapshot().interruptedTurnIds.length, 1);
      else assert.equal(Object.values(fake.snapshot().closeCounts).reduce((sum, count) => sum + count, 0), 1);
      await host.dispose();
    });
  }
});

test("interrupting while a request waits withdraws it and the turn ends canceled", async () => {
  const { fake, host, instanceId } = await fakeHost();
  const session = await host.openSession({ instanceId, cwd });
  let handlerSignal: AbortSignal | undefined;
  const result = await session.run("Wait for a person.", {
    onRequest: (_request, signal) => {
      handlerSignal = signal;
      void session.interrupt();
      return new Promise(() => undefined);
    },
  });
  assert.equal(result.outcome, "canceled");
  assert.equal(handlerSignal?.aborted, true);
  assert.deepEqual(fake.snapshot().resolutions, []);
  assert.deepEqual(fake.snapshot().interruptedTurnIds, [result.turnId]);
  await host.dispose();
});
