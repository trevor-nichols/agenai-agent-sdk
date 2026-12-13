// ------------------------------------------------------------------------------------------------
//                authenticationTeardownRecovery.test.ts - Retrying cancellation and interrupted sign-out
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { inspect } from "node:util";

import { createAgentAuthenticationOutput } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, AgentHostError } from "../src/index.js";
import {
  canary,
  finishDisposal,
  observe,
  refusal,
  setup,
  startTerminalLogin,
  testOptions,
  waitForNativeAbort,
  withAuthentication,
  within,
} from "./support/instrumentedProviders.js";

const terminalOptions = { authentication: { flows: ["terminal"] } } as const;

async function loginWithDeferredCancellation(first: "failed" | "accepted") {
  const cancelConfirmed = Promise.withResolvers<void>();
  const effects: string[] = [];
  const attempts: string[] = [];
  const fixture = await setup({
    fake: terminalOptions,
    modify: (instance) => withAuthentication({
      ...instance,
      async dispose() {
        effects.push("instance disposed");
        await instance.dispose();
      },
    }, (auth) => ({
      ...auth,
      async *start({ attemptId }) {
        try {
          yield createAgentAuthenticationOutput({
            attemptId, status: "awaiting_user", occurredAt: new Date().toISOString(),
            interaction: { kind: "terminal", output: "Enter code", outputOffset: 0, acceptsInput: true },
          });
          // Aborting this reader cannot stop the native login. The harness must confirm cancel.
          await cancelConfirmed.promise;
        } finally {
          effects.push("reader ended");
        }
      },
      cancel({ attemptId }) {
        attempts.push(attemptId);
        if (attempts.length === 1) {
          effects.push(`cancel ${first}`);
          return first === "failed" ? { status: "failed", error: refusal("native_cancel_failed") } : { status: "accepted" };
        }
        effects.push("cancel confirmed");
        cancelConfirmed.resolve();
        return { status: "canceled" };
      },
    })),
  });
  return { ...fixture, cancelConfirmed, effects, attempts };
}

test("a failed login cancel rejects before the reader needs a recovery cancel from disposal", testOptions, async () => {
  const { fake, host, instanceId, cancelConfirmed, effects, attempts } = await loginWithDeferredCancellation("failed");
  try {
    const flowId = await startTerminalLogin(host, instanceId);
    const cancel = observe(host.cancelAuthentication(instanceId, flowId));
    const result = await within(cancel.result, 1_000,
      "cancelAuthentication() stayed pending after a native failed receipt, waiting for a reader only another cancel could end.")
      .finally(() => assert.deepEqual([...effects], ["cancel failed"]));
    assert.equal(result.status, "rejected");
    assert.ok(result.error instanceof AgentHostError || result.error instanceof AgentHostCleanupError);

    await within(host.dispose(), 1_000, "Disposal did not send a second cancel to end the login reader.");
    assert.deepEqual(attempts, [flowId, flowId]);
    assert.deepEqual(effects, ["cancel failed", "cancel confirmed", "reader ended", "instance disposed"]);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  } finally {
    cancelConfirmed.resolve();
    await finishDisposal(host);
  }
});

test("retrying disposal confirms an accepted login cancel before joining its reader", testOptions, async () => {
  const { fake, host, instanceId, cancelConfirmed, effects, attempts } = await loginWithDeferredCancellation("accepted");
  try {
    const flowId = await startTerminalLogin(host, instanceId);
    const disposal = await within(observe(host.dispose()).result, 1_000,
      "Disposal did not report the accepted cancel while the login reader remained live.");
    assert.equal(disposal.status, "rejected");
    assert.ok(disposal.error instanceof AgentHostCleanupError);
    assert.deepEqual([...effects], ["cancel accepted"]);
    assert.equal(fake.snapshot().instanceDisposeCount, 0);

    await within(disposal.error.retryCleanup(), 1_000,
      "retryCleanup() stayed pending behind the reader instead of sending another native cancel.");
    assert.deepEqual(attempts, [flowId, flowId]);
    assert.deepEqual(effects, ["cancel accepted", "cancel confirmed", "reader ended", "instance disposed"]);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  } finally {
    cancelConfirmed.resolve();
    await finishDisposal(host);
  }
});

test("disposal confirms an interrupted sign-out that was already dispatched", testOptions, async () => {
  const dispatched = Promise.withResolvers<void>();
  const fixtureCleanup = new AbortController();
  const effects: string[] = [];
  let nativeLive = false;
  let attempts = 0;
  const { fake, host, instanceId } = await setup({
    fake: terminalOptions,
    modify: (instance) => withAuthentication({
      ...instance,
      async dispose() {
        effects.push(nativeLive ? "instance disposed while sign-out live" : "instance disposed after sign-out");
        await instance.dispose();
      },
    }, (auth) => ({
      ...auth,
      async signOut({ signal } = {}) {
        assert.ok(signal);
        attempts += 1;
        if (attempts > 1) {
          await setImmediate();
          if (!fixtureCleanup.signal.aborted) signal.throwIfAborted();
          nativeLive = false;
          effects.push("native sign-out confirmed");
          return { status: "completed" };
        }
        nativeLive = true;
        effects.push("native sign-out dispatched");
        dispatched.resolve();
        if (!await waitForNativeAbort(signal, fixtureCleanup.signal)) throw new Error("Fixture released after verification.");

        effects.push("sign-out caller aborted");
        const reason: unknown = signal.reason;
        // Keep the thrown reason's identity while giving it a provider diagnostic that must stay private.
        if (reason instanceof Error) Reflect.defineProperty(reason, "cause", { value: new Error(canary) });
        throw reason;
      },
    })),
  });
  const signOut = observe(host.signOut(instanceId));
  try {
    await dispatched.promise;
    const disposal = observe(host.dispose());
    const [refusal, disposed] = await within(Promise.all([signOut.result, disposal.result]), 1_000,
      "Disposal did not confirm the native sign-out after the first caller aborted.");
    assert.equal(refusal.status, "rejected");
    assert.ok(refusal.error instanceof AgentHostError || refusal.error instanceof AgentHostCleanupError);
    assert.equal(inspect(refusal.error, { showHidden: true, depth: null, customInspect: false }).includes(canary), false,
      "The sign-out refusal exposed a provider diagnostic.");
    assert.deepEqual([...effects],
      ["native sign-out dispatched", "sign-out caller aborted", "native sign-out confirmed", "instance disposed after sign-out"],
      "Disposal must confirm a dispatched sign-out before releasing the instance.");
    assert.deepEqual(disposed, { status: "fulfilled", value: undefined });
    assert.equal(attempts, 2);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  } finally {
    fixtureCleanup.abort();
    await finishDisposal(host);
    await signOut.result;
  }
});
