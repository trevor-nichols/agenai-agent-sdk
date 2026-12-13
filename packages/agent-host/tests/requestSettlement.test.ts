// ------------------------------------------------------------------------------------------------
//                requestSettlement.test.ts - Native teardown for expired requests and refused cancel
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { createAgentEventOutput } from "@agen-ai/agent-runtime";

import {
  hostError,
  observe,
  refusal,
  requestTimeoutMs,
  sessionId,
  settlementMarginMs,
  setup,
  testOptions,
  withSession,
  within,
} from "./support/instrumentedProviders.js";

test("A native expiry after selection settles run with native teardown", testOptions, async () => {
  const expired = Promise.withResolvers<void>();
  const resolutions: string[] = [];
  const events: string[] = [];
  const { fake, host, open } = await setup({
    host: { limits: { requestTimeoutMs } },
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      startTurn(input) {
        const execution = session.startTurn(input);
        return {
          ...execution,
          outputs: (async function* () {
            for await (const output of execution.outputs) {
              yield output;
              if (output.kind === "event" && output.event.type === "turn.state_changed"
                && output.event.payload.state === "waiting_for_request") {
                await expired.promise;
                yield createAgentEventOutput({
                  protocolVersion: output.event.protocolVersion,
                  sessionId: output.event.sessionId,
                  turnId: output.event.turnId,
                  occurredAt: output.event.occurredAt,
                  type: "request.unavailable",
                  payload: { requestId: output.event.payload.requestId, reason: "expired" },
                });
              }
            }
          })(),
          async resolveRequest({ resolution }) {
            resolutions.push(resolution.disposition);
            expired.resolve();
            return { status: "rejected", requestState: "unavailable", error: refusal("native_request_expired") };
          },
        };
      },
    })),
  });
  const session = await open();
  const run = observe(session.run("Answer as the native request expires.", {
    onEvent(event) { events.push(event.type); },
    async onRequest(request) {
      assert.equal(request.requestKind, "approval");
      return { requestKind: "approval", requestId: request.requestId, disposition: "selected", optionId: request.options[0]!.optionId };
    },
  }));
  await expired.promise;
  assert.deepEqual(resolutions, ["selected"]);
  const result = await within(run.result, requestTimeoutMs + settlementMarginMs,
    "run() stayed pending after the native request expired following selection.");
  assert.equal(result.status, "rejected");
  assert.ok(hostError("agent_host_request_unsettled")(result.error), String(result.error));
  const native = fake.snapshot();
  assert.equal(native.turnIds.length, 1);
  assert.ok(events.includes("request.opened"));
  assert.ok(native.interruptedTurnIds.includes(native.turnIds[0]!) || native.closeCounts[sessionId] === 1,
    "The expired request must end its native turn by interrupting or closing it.");
  await host.dispose();
});

test("A refused native interruption closes the session and settles run within the request deadline", testOptions, async () => {
  const resolutions: string[] = [];
  const interruptions: string[] = [];
  const { fake, host, open } = await setup({
    host: { limits: { requestTimeoutMs } },
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      interruption: {
        kind: "supported",
        async interruptTurn({ turnId }) {
          interruptions.push(turnId);
          return { status: "failed", error: refusal("native_interrupt_refused") };
        },
      },
      startTurn(input) {
        return { ...session.startTurn(input), async resolveRequest({ resolution }) {
          resolutions.push(resolution.disposition);
          return { status: "rejected", requestState: "pending", error: refusal("native_cancel_refused") };
        } };
      },
    })),
  });
  const session = await open();
  const result = await within(observe(session.run("Let the request time out.", {
    onRequest: () => new Promise(() => {}),
  })).result, requestTimeoutMs + settlementMarginMs, "run() stayed pending after native interruption was refused.");

  assert.equal(result.status, "rejected");
  assert.ok(hostError("agent_host_request_unsettled")(result.error), String(result.error));
  assert.deepEqual(resolutions, ["canceled"]);
  assert.equal(fake.snapshot().turnIds.length, 1);
  assert.deepEqual(interruptions, fake.snapshot().turnIds);
  assert.equal(fake.snapshot().closeCounts[sessionId], 1);
  await host.dispose();
});

test("A refused cancel outranks a throwing onOutput callback", testOptions, async () => {
  const entered = Promise.withResolvers<void>();
  const throwing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const resolutions: string[] = [];
  const { fake, host, open } = await setup({
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      startTurn(input) {
        return { ...session.startTurn(input), async resolveRequest({ resolution }) {
          resolutions.push(resolution.disposition);
          entered.resolve();
          await release.promise;
          return { status: "rejected", requestState: "pending", error: refusal("native_cancel_refused") };
        } };
      },
    })),
  });
  const session = await open();
  const run = observe(session.run("Fail while a native cancel is in flight.", {
    async onOutput(output) {
      if (output.kind !== "event" || output.event.type !== "request.opened") return;
      await entered.promise;
      throwing.resolve();
      throw new Error("The application's output callback failed.");
    },
  }));
  await throwing.promise;
  await setImmediate();
  release.resolve();
  const result = await run.result;

  assert.deepEqual(resolutions, ["canceled"]);
  assert.equal(fake.snapshot().turnIds.length, 1);
  assert.equal(fake.snapshot().closeCounts[sessionId], 1);
  assert.equal(result.status, "rejected");
  assert.ok(hostError("agent_host_request_unsettled")(result.error), String(result.error));
  await host.dispose();
});
