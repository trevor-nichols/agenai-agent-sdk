// ------------------------------------------------------------------------------------------------
//                loginReaderOwnership.test.ts - Native login ownership after abort and terminal output
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput, createAgentLifecycleOutput } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, AgentHostError } from "../src/index.js";
import {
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

function terminalPrompt(attemptId: string, occurredAt: string) {
  return createAgentAuthenticationOutput({
    attemptId, occurredAt, status: "awaiting_user",
    interaction: { kind: "terminal", output: "Enter the login code", outputOffset: 0, acceptsInput: true },
  });
}

for (const receipt of ["accepted", "failed"] as const) {
  test(`a login reader's abort after a cancel receipt of ${receipt} keeps native login ownership`, testOptions, async () => {
    const fixtureCleanup = new AbortController();
    const readerAborted = Promise.withResolvers<void>();
    const calls: string[] = [];
    let nativeLive = false;
    let disposedWhileLive = false;
    const { fake, host, instanceId, open } = await setup({
      fake: terminalOptions,
      modify: (instance) => withAuthentication({
        ...instance,
        async dispose() {
          disposedWhileLive = nativeLive;
          await instance.dispose();
        },
      }, (auth) => ({
        ...auth,
        async *start({ attemptId, signal }) {
          assert.ok(signal);
          nativeLive = true;
          yield terminalPrompt(attemptId, new Date().toISOString());
          if (await waitForNativeAbort(signal, fixtureCleanup.signal)) {
            readerAborted.resolve();
            throw signal.reason;
          }
        },
        cancel({ attemptId }) {
          calls.push(attemptId);
          if (!nativeLive) return { status: "canceled" };
          return receipt === "accepted"
            ? { status: "accepted" }
            : { status: "failed", error: refusal("native_login_cancel_failed") };
        },
      })),
    });
    try {
      const flowId = await startTerminalLogin(host, instanceId);
      const cancel = observe(host.cancelAuthentication(instanceId, flowId));
      await within(readerAborted.promise, 1_000, "The login reader never observed the cancel signal.");
      await setImmediate();
      const opening = observe(open());
      await setImmediate();
      const createdWhileLive = fake.snapshot().createdSessionIds;
      const disposal = observe(host.dispose());
      await setImmediate();
      const disposedBeforeConfirmation = fake.snapshot().instanceDisposeCount;
      const fulfilledBeforeConfirmation = disposal.status() === "fulfilled";

      nativeLive = false;
      await finishDisposal(host, disposal.result);
      const cancelResult = await cancel.result;
      if (receipt === "failed") {
        assert.equal(cancelResult.status, "rejected");
        assert.ok(cancelResult.error instanceof AgentHostError || cancelResult.error instanceof AgentHostCleanupError);
      }
      await opening.result;

      assert.equal(calls[0], flowId);
      assert.deepEqual({ createdWhileLive, disposedBeforeConfirmation, fulfilledBeforeConfirmation, disposedWhileLive }, {
        createdWhileLive: [], disposedBeforeConfirmation: 0, fulfilledBeforeConfirmation: false, disposedWhileLive: false,
      }, "A reader abort does not confirm that the provider ended its login.");
      assert.equal(fake.snapshot().instanceDisposeCount, 1);
    } finally {
      nativeLive = false;
      fixtureCleanup.abort();
      await finishDisposal(host);
    }
  });
}

test("a lifecycle item after completed login does not retire the reader before native cleanup", testOptions, async () => {
  const complete = Promise.withResolvers<void>();
  const lifecycleOffered = Promise.withResolvers<void>();
  const settleNative = Promise.withResolvers<void>();
  const effects: string[] = [];
  let nativeLive = false;
  const { fake, host, instanceId, open } = await setup({
    fake: terminalOptions,
    modify: (instance) => withAuthentication({
      ...instance,
      async dispose() {
        effects.push(nativeLive ? "disposed while native login live" : "disposed after native settlement");
        await instance.dispose();
      },
    }, (auth) => ({
      ...auth,
      async *start({ attemptId }) {
        const occurredAt = new Date().toISOString();
        nativeLive = true;
        try {
          yield terminalPrompt(attemptId, occurredAt);
          await complete.promise;
          yield createAgentAuthenticationOutput({ attemptId, occurredAt, status: "completed" });
          lifecycleOffered.resolve();
          yield createAgentLifecycleOutput({ type: "process.ready", occurredAt, message: "Login result is ready. Native cleanup follows." });
          effects.push("reader joined cleanup");
          await settleNative.promise;
        } finally {
          effects.push(nativeLive ? "reader exited while native login live" : "reader exited after native settlement");
        }
      },
      cancel() {
        return { status: nativeLive ? "accepted" : "canceled" };
      },
    })),
  });

  try {
    await startTerminalLogin(host, instanceId);
    complete.resolve();
    await lifecycleOffered.promise;
    await setImmediate();
    const opening = observe(open());
    await setImmediate();
    const createdWhileLive = fake.snapshot().createdSessionIds;
    const disposal = observe(host.dispose());
    await setImmediate();
    const beforeSettlement = { createdWhileLive, disposed: fake.snapshot().instanceDisposeCount, disposal: disposal.status() };
    nativeLive = false;
    settleNative.resolve();
    await finishDisposal(host, disposal.result);
    await opening.result;

    assert.deepEqual(beforeSettlement, { createdWhileLive: [], disposed: 0, disposal: "pending" },
      "The host must keep the login reader active through its post-terminal output and cleanup.");
    assert.deepEqual(effects, ["reader joined cleanup", "reader exited after native settlement", "disposed after native settlement"]);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  } finally {
    complete.resolve();
    nativeLive = false;
    settleNative.resolve();
    await finishDisposal(host);
  }
});
