// ------------------------------------------------------------------------------------------------
//                nativeRollbackSettlement.test.ts - Ownership through opening and turn teardown
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, AgentHostError, createInMemoryAgentSessionStore, type AgentSessionStore } from "../src/index.js";
import {
  finishDisposal,
  hostError,
  observe,
  refusal,
  sessionId,
  settlementMarginMs,
  setup,
  testOptions,
  withAuthentication,
  withSession,
  within,
} from "./support/instrumentedProviders.js";

test("a dispatched opening rollback blocks login until its native close is confirmed", testOptions, async () => {
  const closing = Promise.withResolvers<void>();
  const failClose = Promise.withResolvers<void>();
  const memory = createInMemoryAgentSessionStore();
  const nativeLogins: string[] = [];
  const store: AgentSessionStore = {
    ...memory,
    async save(record, expectedOwner) {
      if (record.sessionId === sessionId) throw new Error("The opening save was rejected before any write.");
      await memory.save(record, expectedOwner);
    },
    delete: (id, owner) => memory.delete(id, owner),
  };
  let closes = 0;
  const { fake, host, instanceId, open } = await setup({
    fake: { authentication: { flows: ["terminal"] } },
    host: { store },
    modify: (instance) => withSession(withAuthentication(instance, (auth) => ({
      ...auth,
      async *start({ attemptId }) {
        nativeLogins.push(attemptId);
        yield createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt: new Date().toISOString() });
      },
    })), (session) => ({
      ...session,
      async close(input) {
        closes += 1;
        if (closes === 1) {
          assert.equal(input.reason, "error");
          closing.resolve();
          await failClose.promise;
          throw new Error("The native session is still open after rollback close failed.");
        }
        await session.close(input);
      },
    })),
  });
  const opening = observe(open());
  const login = () => observe(host.startAuthentication(instanceId, { flow: "terminal" }));

  try {
    await closing.promise;
    assert.equal(opening.status(), "pending");
    assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId]);
    assert.equal(fake.snapshot().closeCounts[sessionId], undefined);

    const beforeFailure = login();
    await setImmediate();
    const loginsWhileClosePending = [...nativeLogins];
    const reportedLoginWhilePending = beforeFailure.status() === "fulfilled";
    failClose.resolve();
    const failed = await opening.result;
    assert.equal(failed.status, "rejected");
    assert.ok(failed.error instanceof AgentHostCleanupError);

    const afterFailure = login();
    await setImmediate();
    const loginsWhileCloseUnsettled = [...nativeLogins];
    const reportedLoginWhileUnsettled = afterFailure.status() === "fulfilled";
    const closedBeforeRetry = fake.snapshot().closeCounts[sessionId];
    await failed.error.retryCleanup();
    for (const outcome of await Promise.all([beforeFailure.result, afterFailure.result])) {
      if (outcome.status === "rejected") assert.ok(outcome.error instanceof AgentHostError || outcome.error instanceof AgentHostCleanupError);
    }
    const recovered = await host.startAuthentication(instanceId, { flow: "terminal" });
    await setImmediate();
    assert.ok(recovered.flowId && nativeLogins.includes(recovered.flowId));
    assert.equal(closes, 2);
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    assert.equal(await memory.load(sessionId), null);
    assert.deepEqual({
      loginsWhileClosePending, loginsWhileCloseUnsettled, reportedLoginWhilePending, reportedLoginWhileUnsettled, closedBeforeRetry,
    }, {
      loginsWhileClosePending: [], loginsWhileCloseUnsettled: [],
      reportedLoginWhilePending: false, reportedLoginWhileUnsettled: false, closedBeforeRetry: undefined,
    },
      "Neither an entered rollback close nor a failed close can admit a native login while the session is live.");
  } finally {
    failClose.resolve();
    await opening.result;
    await finishDisposal(host);
  }
});

test("an accepted interruption does not settle a timed-out request's native turn", testOptions, async () => {
  const requestTimeoutMs = 25;
  const resolutions: string[] = [];
  const interrupts: string[] = [];
  const { fake, host, open } = await setup({
    host: { limits: { requestTimeoutMs } },
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      interruption: {
        kind: "supported",
        async interruptTurn({ turnId }) {
          interrupts.push(turnId);
          // The provider accepted the command, but the native turn continues to wait for its request.
          return { status: "accepted" };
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
  const run = observe(session.run("Wait for an approval that the application never answers.", {
    onRequest: async (_request, signal) => {
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return null;
    },
  }));

  try {
    const result = await within(run.result, requestTimeoutMs + settlementMarginMs,
      "run() stayed pending after an accepted interruption left the native turn running.")
      .finally(() => {
        assert.deepEqual(resolutions, ["canceled"]);
        const { turnIds } = fake.snapshot();
        assert.equal(turnIds.length, 1);
        assert.deepEqual(interrupts, turnIds);
      });
    if (result.status === "rejected") assert.ok(hostError("agent_host_request_unsettled")(result.error), String(result.error));
    else assert.ok(result.value.outcome === "canceled" || result.value.outcome === "failed");
    assert.equal(fake.snapshot().closeCounts[sessionId], 1,
      "The provider ends this native turn only when its session is closed.");
  } finally {
    await finishDisposal(host);
    await run.result;
  }
});
