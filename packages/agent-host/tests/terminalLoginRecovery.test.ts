// ------------------------------------------------------------------------------------------------
//                terminalLoginRecovery.test.ts - Expiry and definitive cancellation release terminal login work
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput } from "@agen-ai/agent-runtime";

import { finishDisposal, observe, refusal, setup, startTerminalLogin, testOptions, waitForNativeAbort, withAuthentication, within } from "./support/instrumentedProviders.js";

const terminal = { authentication: { flows: ["terminal"] } } as const;

function prompt(attemptId: string) {
  return createAgentAuthenticationOutput({
    attemptId, occurredAt: new Date().toISOString(), status: "awaiting_user",
    interaction: { kind: "terminal", output: "Enter code", outputOffset: 0, acceptsInput: true },
  });
}

test("the login deadline cancels typed input still pending after the reader reports expiry", testOptions, async (t) => {
  const authenticationTimeoutMs = 500;
  const inputEntered = Promise.withResolvers<void>();
  const expire = Promise.withResolvers<void>();
  const readerEnded = Promise.withResolvers<void>();
  const releaseInput = Promise.withResolvers<void>();
  const rescue = new AbortController();
  const attempts: string[] = [];
  const cancels: string[] = [];
  const { host, instanceId } = await setup({
    fake: terminal, host: { limits: { authenticationTimeoutMs } },
    modify: (instance) => withAuthentication(instance, (auth) => ({
      ...auth,
      async *start({ attemptId, signal }) {
        assert.ok(signal);
        attempts.push(attemptId);
        if (attempts.length > 1) {
          yield prompt(attemptId);
          await waitForNativeAbort(signal, rescue.signal);
          return;
        }
        try {
          yield prompt(attemptId);
          await expire.promise;
          yield createAgentAuthenticationOutput({ attemptId, occurredAt: new Date().toISOString(), status: "expired" });
        } finally {
          readerEnded.resolve();
        }
      },
      async respond() {
        inputEntered.resolve();
        await releaseInput.promise;
        return { status: "failed", error: refusal("expired_input") };
      },
      cancel({ attemptId }) {
        cancels.push(attemptId);
        releaseInput.resolve();
        return { status: "canceled" };
      },
    })),
  });

  let response: Promise<unknown> | undefined;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const flowId = await startTerminalLogin(host, instanceId);
    const responding = observe(host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data: "code" } }));
    response = responding.result;
    await inputEntered.promise;
    expire.resolve();
    await readerEnded.promise;
    await setImmediate();
    t.mock.timers.tick(authenticationTimeoutMs + 1);
    await setImmediate();
    t.mock.timers.reset();

    await within(responding.result, 500, "The login deadline left terminal input pending after the reader expired.");
    assert.deepEqual(cancels, [flowId], "The login deadline must deliver native cancel for the expired attempt.");
    const nextId = await within(startTerminalLogin(host, instanceId), 500, "A later terminal login could not start after expiry.");
    assert.notEqual(nextId, flowId);
    assert.deepEqual(attempts, [flowId, nextId]);
  } finally {
    t.mock.timers.reset();
    expire.resolve();
    releaseInput.resolve();
    rescue.abort();
    await finishDisposal(host);
    await response;
  }
});

test("reader cleanup failure after definitive login cancellation does not block the next login", testOptions, async () => {
  const nativeCanceled = Promise.withResolvers<void>();
  const releaseCleanup = Promise.withResolvers<void>();
  const nextReaderEntered = Promise.withResolvers<void>();
  const rescue = new AbortController();
  const attempts: string[] = [];
  const effects: string[] = [];
  const { host, instanceId } = await setup({
    fake: terminal,
    modify: (instance) => withAuthentication(instance, (auth) => ({
      ...auth,
      async *start({ attemptId, signal }) {
        assert.ok(signal);
        attempts.push(attemptId);
        const first = attempts.length === 1;
        if (!first) nextReaderEntered.resolve();
        try {
          yield prompt(attemptId);
          await waitForNativeAbort(signal, rescue.signal);
        } finally {
          if (first) {
            await releaseCleanup.promise;
            effects.push("reader cleanup threw");
            throw new Error("pipe closed");
          }
        }
      },
      cancel({ attemptId }) {
        if (attemptId === attempts[0]) {
          effects.push("native login canceled");
          nativeCanceled.resolve();
        }
        return { status: "canceled" };
      },
    })),
  });

  try {
    const flowId = await startTerminalLogin(host, instanceId);
    const cancellation = observe(host.cancelAuthentication(instanceId, flowId));
    await within(nativeCanceled.promise, 500, "The provider did not receive the first login's cancel.");
    await setImmediate();
    releaseCleanup.resolve();
    const canceled = await within(cancellation.result, 500, "Cancellation waited after the provider ended the login.");
    const next = await within(observe(host.startAuthentication(instanceId, { flow: "terminal" })).result, 500,
      "The next login did not settle after confirmed cancellation.");
    assert.deepEqual(effects, ["native login canceled", "reader cleanup threw"]);
    assert.deepEqual({ cancellation: canceled.status, nextLogin: next.status }, { cancellation: "fulfilled", nextLogin: "fulfilled" },
      "A reader error after confirmed cancellation must not recreate a login fence.");
    assert.equal(next.status, "fulfilled");
    assert.notEqual(next.value.flowId, flowId);
    await within(nextReaderEntered.promise, 500, "The next login did not enter the provider.");
    assert.deepEqual(attempts, [flowId, next.value.flowId]);
  } finally {
    releaseCleanup.resolve();
    rescue.abort();
    await finishDisposal(host);
  }
});
