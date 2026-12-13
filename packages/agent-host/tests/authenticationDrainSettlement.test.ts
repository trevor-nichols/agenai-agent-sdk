// ------------------------------------------------------------------------------------------------
//                authenticationDrainSettlement.test.ts - Login input recovery and terminal output drain
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput, createAgentAuthenticationState } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, AgentHostError } from "../src/index.js";
import {
  finishDisposal,
  observe,
  sessionId,
  setup,
  startTerminalLogin,
  testOptions,
  waitForNativeAbort,
  withAuthentication,
  within,
} from "./support/instrumentedProviders.js";

const terminalOptions = { authentication: { flows: ["terminal"] } } as const;

function terminalPrompt(attemptId: string, occurredAt: string) {
  return createAgentAuthenticationOutput({
    attemptId, status: "awaiting_user", occurredAt,
    interaction: { kind: "terminal", output: "Enter code", outputOffset: 0, acceptsInput: true },
  });
}

for (const receipt of ["throws on abort", "returns accepted"] as const) {
  test(`disposal recovers a terminal input that ${receipt} after its login reader ends`, testOptions, async () => {
    const inputEntered = Promise.withResolvers<void>();
    const completeLogin = Promise.withResolvers<void>();
    const readerEnded = Promise.withResolvers<void>();
    const issueReceipt = Promise.withResolvers<void>();
    const fixtureCleanup = new AbortController();
    const effects: string[] = [];
    const inputs: Array<{ attemptId: string; data: string }> = [];
    const cancels: string[] = [];
    let inputLive = false;

    const { fake, host, instanceId } = await setup({
      fake: terminalOptions,
      modify: (instance) => withAuthentication({
        ...instance,
        async dispose() {
          effects.push(inputLive ? "instance disposed with unsettled input" : "instance disposed after recovery");
          await instance.dispose();
        },
      }, (auth) => ({
        ...auth,
        async *start({ attemptId }) {
          const occurredAt = new Date().toISOString();
          try {
            yield terminalPrompt(attemptId, occurredAt);
            await completeLogin.promise;
            yield createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt });
          } finally {
            effects.push("login reader ended");
            readerEnded.resolve();
          }
        },
        async respond({ attemptId, input, signal }) {
          assert.ok(signal);
          inputs.push({ attemptId, data: input.data });
          inputLive = true;
          effects.push("input dispatched");
          inputEntered.resolve();
          if (receipt === "returns accepted") {
            await issueReceipt.promise;
            effects.push("input accepted");
            return { status: "accepted" };
          }
          if (!await waitForNativeAbort(signal, fixtureCleanup.signal)) throw new Error("Fixture released after verification.");
          effects.push("input aborted without receipt");
          throw signal.reason;
        },
        async cancel({ attemptId, signal }) {
          cancels.push(attemptId);
          await setImmediate();
          if (!fixtureCleanup.signal.aborted) signal?.throwIfAborted();
          inputLive = false;
          effects.push("recovery cancel confirmed");
          return { status: "canceled" };
        },
      })),
    });

    let responding: Promise<unknown> | undefined;
    try {
      const flowId = await startTerminalLogin(host, instanceId);
      const response = observe(host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data: "test-input" } }));
      responding = response.result;
      await inputEntered.promise;
      completeLogin.resolve();
      await readerEnded.promise;
      await setImmediate();
      assert.equal(response.status(), "pending");

      const disposal = observe(host.dispose());
      issueReceipt.resolve();
      const outcome = await within(disposal.result, 1_000, "Disposal did not settle the pending terminal input.");
      const disposedWithoutRecovery = fake.snapshot().instanceDisposeCount !== 0 && cancels.length === 0;
      await within(finishDisposal(host, Promise.resolve(outcome)), 1_000, "Terminal input recovery did not finish.");
      const responseResult = await response.result;
      if (receipt === "throws on abort") {
        assert.equal(responseResult.status, "rejected");
        assert.ok(responseResult.error instanceof AgentHostError || responseResult.error instanceof AgentHostCleanupError);
      }
      assert.deepEqual(inputs, [{ attemptId: flowId, data: "test-input" }], "The application input must never be replayed.");
      assert.deepEqual({ disposedWithoutRecovery, cancels, effects }, {
        disposedWithoutRecovery: false,
        cancels: [flowId],
        effects: [
          "input dispatched", "login reader ended",
          receipt === "returns accepted" ? "input accepted" : "input aborted without receipt",
          "recovery cancel confirmed", "instance disposed after recovery",
        ],
      }, "Disposal must confirm a recovery cancel for the unsettled input before releasing the instance.");
      assert.equal(fake.snapshot().instanceDisposeCount, 1);
    } finally {
      completeLogin.resolve();
      issueReceipt.resolve();
      fixtureCleanup.abort();
      await finishDisposal(host);
      await responding;
    }
  });
}

test("terminal login cleanup advances without waiting for account verification", testOptions, async () => {
  const completeLogin = Promise.withResolvers<void>();
  const advanced = Promise.withResolvers<void>();
  const releaseCleanup = Promise.withResolvers<void>();
  const releaseVerification = Promise.withResolvers<void>();
  const watcher = new AbortController();
  const effects: string[] = [];
  const { fake, host, instanceId, open } = await setup({
    fake: terminalOptions,
    modify: (instance) => withAuthentication({
      ...instance,
      authenticationState: {
        async read() {
          // This independently scheduled response does not depend on iterator progress.
          effects.push("verification entered");
          await releaseVerification.promise;
          effects.push("verification returned");
          return createAgentAuthenticationState({
            status: "authenticated", method: "harness_login", accountLabel: "Probe account", checkedAt: new Date().toISOString(),
          });
        },
      },
    }, (auth) => ({
      ...auth,
      async *start({ attemptId }) {
        const occurredAt = new Date().toISOString();
        yield terminalPrompt(attemptId, occurredAt);
        await completeLogin.promise;
        try {
          yield createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt });
        } finally {
          effects.push("iterator advanced past completed");
          advanced.resolve();
          await releaseCleanup.promise;
          effects.push("native login cleanup ended");
        }
      },
    })),
  });

  try {
    const flowId = await startTerminalLogin(host, instanceId);
    const verified = observe((async () => {
      for await (const state of host.watchAuthentication(instanceId, watcher.signal)) {
        if (state.flowId === flowId && state.phase === "succeeded" && state.account.status === "authenticated") return state;
      }
      throw new Error("The login watcher ended before the account became authenticated.");
    })());
    completeLogin.resolve();
    await within(advanced.promise, 1_000, "The host waited for account verification before advancing past the terminal login output.")
      .catch((error: unknown) => {
        assert.ok(effects.includes("verification entered"), "The provider never entered account verification.");
        throw error;
      });
    assert.ok(effects.includes("iterator advanced past completed"));
    assert.equal(effects.includes("verification returned"), false);
    releaseCleanup.resolve();
    releaseVerification.resolve();

    const result = await within(verified.result, 1_000, "The completed login did not publish the authenticated account.");
    assert.equal(result.status, "fulfilled");
    assert.equal(result.value.account.method, "harness_login");
    assert.equal(result.value.account.accountLabel, "Probe account");
    await setImmediate();
    const session = await open();
    assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId]);
    assert.ok(effects.includes("native login cleanup ended"));
    await session.close();
  } finally {
    watcher.abort();
    completeLogin.resolve();
    releaseCleanup.resolve();
    releaseVerification.resolve();
    await finishDisposal(host);
  }
});
