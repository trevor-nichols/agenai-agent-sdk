// ------------------------------------------------------------------------------------------------
//                loginCancellationSettlement.test.ts - Cancellation owns pending terminal input and reader cleanup
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, createInMemoryAgentSessionStore } from "../src/index.js";
import { finishDisposal, hostError, observe, refusal, setup, startTerminalLogin, testOptions, withAuthentication, within } from "./support/instrumentedProviders.js";

async function terminalFixture(options: { input?: "accepted" | "completed"; holdCancel?: boolean; holdCleanup?: boolean; timeoutMs?: number } = {}) {
  const inputEntered = Promise.withResolvers<void>();
  const releaseInput = Promise.withResolvers<void>();
  const expire = Promise.withResolvers<true>();
  const cleanupEntered = Promise.withResolvers<void>();
  const releaseCleanup = Promise.withResolvers<void>();
  const cancelEntered = Promise.withResolvers<void>();
  const firstCancel = Promise.withResolvers<"failed" | "canceled">();
  const cancelConfirmed = Promise.withResolvers<void>();
  const attempts: string[] = [];
  const appliedInputs: string[] = [];
  const cancels: { attemptId: string; reason: string | undefined }[] = [];
  const { fake, host, instanceId } = await setup({
    fake: { authentication: { flows: ["terminal"] } },
    host: { store: createInMemoryAgentSessionStore(), ...(options.timeoutMs === undefined ? {} : { limits: { authenticationTimeoutMs: options.timeoutMs } }) },
    modify: (instance) => withAuthentication(instance, (auth) => ({
      ...auth,
      async *start({ attemptId, signal }) {
        assert.ok(signal);
        attempts.push(attemptId);
        const first = attempts.length === 1;
        const stopped = Promise.withResolvers<false>();
        const abort = () => stopped.resolve(false);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        try {
          yield createAgentAuthenticationOutput({
            attemptId, occurredAt: new Date().toISOString(), status: "awaiting_user",
            interaction: { kind: "terminal", output: "Enter code", outputOffset: 0, acceptsInput: true },
          });
          const expired = await (first ? Promise.race([expire.promise, stopped.promise]) : stopped.promise);
          if (expired) yield createAgentAuthenticationOutput({ attemptId, occurredAt: new Date().toISOString(), status: "expired" });
        } finally {
          signal.removeEventListener("abort", abort);
          if (first) {
            cleanupEntered.resolve();
            if (options.holdCleanup) await releaseCleanup.promise;
          }
        }
      },
      async respond({ input }) {
        if (options.input === "completed") appliedInputs.push(input.data);
        inputEntered.resolve();
        if (options.input === "accepted") return { status: "accepted" };
        // In the completed case the harness has already taken the input, but its reply is independently held.
        await releaseInput.promise;
        return options.input === "completed" ? { status: "completed" } : { status: "failed", error: refusal("login_ended") };
      },
      async cancel({ attemptId, reason }) {
        cancels.push({ attemptId, reason });
        cancelEntered.resolve();
        if (options.holdCancel && cancels.length === 1 && await firstCancel.promise === "failed") {
          return { status: "failed", error: refusal("first_login_cancel_failed") };
        }
        if (options.holdCancel && reason === "timeout" && cancels.length > 1) {
          await firstCancel.promise;
          return { status: "failed", error: refusal("duplicate_expiry_cancel") };
        }
        cancelConfirmed.resolve();
        if (options.input === undefined) releaseInput.resolve();
        return { status: "canceled" };
      },
    })),
  });
  return {
    fake, host, inputEntered, releaseInput, expire, cleanupEntered, releaseCleanup, cancelEntered, firstCancel, cancelConfirmed, attempts, appliedInputs, cancels,
    start: () => startTerminalLogin(host, instanceId),
    respond: (flowId: string) => observe(host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data: "code" } })),
    cancel: (flowId: string) => observe(host.cancelAuthentication(instanceId, flowId)),
    async finish() {
      firstCancel.resolve("canceled");
      releaseInput.resolve();
      releaseCleanup.resolve();
      await finishDisposal(host);
    },
  };
}

test("disposal reports or recovers a refused cancel without waiting on its typed input", testOptions, async () => {
  const fixture = await terminalFixture({ holdCancel: true });
  try {
    const flowId = await fixture.start();
    const input = fixture.respond(flowId);
    await within(fixture.inputEntered.promise, 500, "The typed input did not reach the provider.");
    const cancel = fixture.cancel(flowId);
    await within(fixture.cancelEntered.promise, 500, "The explicit cancel did not reach the provider.");
    const disposing = observe(fixture.host.dispose());
    fixture.firstCancel.resolve("failed");
    const canceled = await within(cancel.result, 500, "The failed explicit cancel did not reject.");
    assert.equal(canceled.status, "rejected");
    const disposed = await within(disposing.result, 500, "Disposal waited behind input that only a successful cancel releases.");
    if (disposed.status === "rejected") {
      assert.ok(disposed.error instanceof AgentHostCleanupError);
      await within(disposed.error.retryCleanup(), 500, "The cleanup owner did not cancel the login and release its input.");
    }
    await within(input.result, 500, "Disposal left the typed input pending.");
    assert.equal(fixture.cancels.length, 2);
    assert.deepEqual(fixture.cancels.map(({ attemptId }) => attemptId), [flowId, flowId]);
    assert.equal(fixture.fake.snapshot().instanceDisposeCount, 1);
  } finally {
    await fixture.finish();
  }
});

test("expiry shares the pending explicit cancel and permits a later terminal login", testOptions, async (t) => {
  const timeoutMs = 500;
  const fixture = await terminalFixture({ holdCancel: true, timeoutMs });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const flowId = await fixture.start();
    const input = fixture.respond(flowId);
    await fixture.inputEntered.promise;
    const cancel = fixture.cancel(flowId);
    await fixture.cancelEntered.promise;
    t.mock.timers.tick(timeoutMs + 1);
    await setImmediate();
    const acrossExpiry = [...fixture.cancels];
    fixture.firstCancel.resolve("canceled");
    await setImmediate();
    t.mock.timers.reset();
    const [canceled] = await within(Promise.all([cancel.result, input.result]), 500, "The first cancellation did not release its input.");
    const next = await within(observe(fixture.start()).result, 500, "The next terminal login did not settle.");
    assert.deepEqual({ acrossExpiry, cancel: canceled.status, next: next.status }, {
      acrossExpiry: [{ attemptId: flowId, reason: "user_requested" }], cancel: "fulfilled", next: "fulfilled",
    }, "The deadline must join the in-flight cancel without sending a duplicate that fences the next login.");
    assert.equal(next.status, "fulfilled");
    assert.notEqual(next.value, flowId);
    assert.deepEqual(fixture.attempts, [flowId, next.value]);
  } finally {
    t.mock.timers.reset();
    await fixture.finish();
  }
});

test("explicit cancellation still reaches a login whose reader has reported expiry", testOptions, async () => {
  const fixture = await terminalFixture();
  try {
    const flowId = await fixture.start();
    const input = fixture.respond(flowId);
    await within(fixture.inputEntered.promise, 500, "The typed input did not reach the provider.");
    fixture.expire.resolve(true);
    await within(fixture.cleanupEntered.promise, 500, "The reader did not emit expiry and reach cleanup.");
    await setImmediate();
    const canceled = await within(fixture.cancel(flowId).result, 500, "Explicit cancel did not settle after reader expiry.");
    const code = canceled.status === "rejected" && hostError("agent_host_authentication_flow_unknown")(canceled.error)
      ? "agent_host_authentication_flow_unknown" : canceled.status;
    assert.deepEqual({ result: code, cancels: [...fixture.cancels] }, {
      result: "fulfilled", cancels: [{ attemptId: flowId, reason: "user_requested" }],
    }, "Reader expiry must not hide an attempt that still owns typed input.");
    await within(input.result, 500, "Native cancel did not release the input after expiry.");
  } finally {
    await fixture.finish();
  }
});

test("retrying accepted input after expiry joins the login reader's held cleanup", testOptions, async () => {
  const fixture = await terminalFixture({ input: "accepted", holdCleanup: true });
  try {
    const flowId = await fixture.start();
    const input = await within(fixture.respond(flowId).result, 500, "Accepted native input did not expose a cleanup owner.");
    assert.equal(input.status, "rejected");
    assert.ok(input.error instanceof AgentHostCleanupError);
    fixture.expire.resolve(true);
    await within(fixture.cleanupEntered.promise, 500, "The expired reader did not enter cleanup.");
    const retry = observe(input.error.retryCleanup());
    await within(fixture.cancelConfirmed.promise, 500, "The input cleanup retry did not cancel the native login.");
    await setImmediate();
    const duringCleanup = retry.status();
    fixture.releaseCleanup.resolve();
    const afterCleanup = await within(retry.result, 500, "The retry did not settle after the reader ended.");
    assert.deepEqual({ duringCleanup, afterCleanup: afterCleanup.status }, { duringCleanup: "pending", afterCleanup: "fulfilled" },
      "The retry fulfilled while reader cleanup was still held.");
    assert.deepEqual(fixture.cancels.map(({ attemptId }) => attemptId), [flowId]);
  } finally {
    await fixture.finish();
  }
});

test("a completed input receipt arriving after definitive cancel rejects the response", testOptions, async () => {
  const fixture = await terminalFixture({ input: "completed" });
  try {
    const flowId = await fixture.start();
    const input = fixture.respond(flowId);
    await within(fixture.inputEntered.promise, 500, "The provider did not apply the typed input.");
    assert.deepEqual(fixture.appliedInputs, ["code"]);
    const cancel = fixture.cancel(flowId);
    await within(fixture.cancelConfirmed.promise, 500, "The native cancel did not finish.");
    await setImmediate();
    fixture.releaseInput.resolve();
    const [responded, canceled] = await within(Promise.all([input.result, cancel.result]), 500, "The cancel and late input receipt did not settle.");
    assert.equal(canceled.status, "fulfilled");
    assert.equal(responded.status, "rejected", "The response reported success after the native login was canceled.");
    assert.ok(hostError("agent_host_authentication_failed")(responded.error));
  } finally {
    await fixture.finish();
  }
});
