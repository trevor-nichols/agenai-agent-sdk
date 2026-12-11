// ------------------------------------------------------------------------------------------------
//                terminalInputTeardown.test.ts - Terminal input ownership after expiry and abort
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput } from "@agen-ai/agent-runtime";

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
    attemptId, status: "awaiting_user", occurredAt,
    interaction: { kind: "terminal", output: "Enter the login code", outputOffset: 0, acceptsInput: true },
  });
}

test("a login reader expiring does not settle its accepted terminal input", testOptions, async () => {
  const receiptIssued = Promise.withResolvers<void>();
  const expire = Promise.withResolvers<void>();
  const readerEnded = Promise.withResolvers<void>();
  const effects: string[] = [];
  const inputs: string[] = [];
  const cancels: string[] = [];
  let inputPending = false;
  const { fake, host, instanceId } = await setup({
    fake: terminalOptions,
    modify: (instance) => withAuthentication({
      ...instance,
      async dispose() {
        effects.push(inputPending ? "instance disposed with input pending" : "instance disposed after recovery");
        await instance.dispose();
      },
    }, (auth) => ({
      ...auth,
      async *start({ attemptId }) {
        const occurredAt = new Date().toISOString();
        try {
          yield terminalPrompt(attemptId, occurredAt);
          await expire.promise;
          effects.push("native login expired");
          yield createAgentAuthenticationOutput({ attemptId, status: "expired", occurredAt });
        } finally {
          effects.push("expired reader ended");
          readerEnded.resolve();
        }
      },
      respond({ attemptId }) {
        inputs.push(attemptId);
        inputPending = true;
        effects.push("input accepted");
        receiptIssued.resolve();
        return { status: "accepted" };
      },
      async cancel({ attemptId }) {
        cancels.push(attemptId);
        await readerEnded.promise;
        inputPending = false;
        effects.push("input recovery confirmed");
        return { status: "canceled" };
      },
    })),
  });

  let responding: Promise<unknown> | undefined;
  try {
    const flowId = await startTerminalLogin(host, instanceId);
    const response = observe(host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data: "probe" } }));
    responding = response.result;
    await receiptIssued.promise;
    await setImmediate();
    expire.resolve();
    await readerEnded.promise;
    await setImmediate();
    await within(finishDisposal(host), 1_000, "Disposal did not recover the input left pending after native login expiry.");
    const result = await response.result;
    const reportedUncertainty = result.status === "rejected"
      ? result.error instanceof AgentHostError || result.error instanceof AgentHostCleanupError
      : result.value.error?.code === "agent_host_authentication_unsettled";
    assert.deepEqual(inputs, [flowId]);
    assert.deepEqual({ cancels, reportedUncertainty, effects }, {
      cancels: [flowId],
      reportedUncertainty: true,
      effects: ["input accepted", "native login expired", "expired reader ended", "input recovery confirmed", "instance disposed after recovery"],
    }, "An accepted input must report uncertainty and stay owned after its expired reader drains.");
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  } finally {
    expire.resolve();
    await finishDisposal(host);
    await responding;
  }
});

test("disposal sends the native cancel before joining input that only the cancel can release", testOptions, async () => {
  const inputEntered = Promise.withResolvers<void>();
  const cancelConfirmed = Promise.withResolvers<void>();
  const endLogin = Promise.withResolvers<void>();
  const readerEnded = Promise.withResolvers<void>();
  const fixtureCleanup = new AbortController();
  const effects: string[] = [];
  const inputs: string[] = [];
  const cancels: string[] = [];
  const { fake, host, instanceId } = await setup({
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
          yield terminalPrompt(attemptId, new Date().toISOString());
          await endLogin.promise;
        } finally {
          readerEnded.resolve();
        }
      },
      async respond({ attemptId, signal }) {
        assert.ok(signal);
        inputs.push(attemptId);
        inputEntered.resolve();
        try {
          if (await waitForNativeAbort(signal, fixtureCleanup.signal)) effects.push("input observed abort");
          await cancelConfirmed.promise;
          // This receipt can arrive after native cancellation has already been confirmed.
          await setImmediate();
          return { status: "failed", error: refusal("native_input_canceled_before_delivery") };
        } finally {
          effects.push("input settled");
        }
      },
      async cancel({ attemptId, signal }) {
        cancels.push(attemptId);
        endLogin.resolve();
        await readerEnded.promise;
        if (!fixtureCleanup.signal.aborted) signal?.throwIfAborted();
        effects.push("cancel confirmed");
        cancelConfirmed.resolve();
        return { status: "canceled" };
      },
    })),
  });

  let responding: Promise<unknown> | undefined;
  try {
    const flowId = await startTerminalLogin(host, instanceId);
    const response = observe(host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data: "probe" } }));
    responding = response.result;
    await inputEntered.promise;
    await within(host.dispose(), 1_000,
      "Disposal stayed pending behind the aborted input instead of sending the cancel that releases it.")
      .finally(() => assert.ok(effects.includes("input observed abort"), "The provider did not observe the input abort."));
    assert.equal((await response.result).status, "rejected");
    assert.deepEqual(inputs, [flowId]);
    assert.deepEqual(cancels, [flowId]);
    assert.deepEqual(effects, ["input observed abort", "cancel confirmed", "input settled", "instance disposed"]);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  } finally {
    fixtureCleanup.abort();
    cancelConfirmed.resolve();
    endLogin.resolve();
    await finishDisposal(host);
    await responding;
  }
});
