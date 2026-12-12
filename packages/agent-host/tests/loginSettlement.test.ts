// ------------------------------------------------------------------------------------------------
//                loginSettlement.test.ts - Terminal login cleanup, retries and session shutdown
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput, type MaterializedAgentProviderInstance } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError } from "../src/index.js";
import {
  hostError,
  observe,
  sessionId,
  setup,
  startTerminalLogin,
  testOptions,
  withAuthentication,
  withSession,
  within,
} from "./support/instrumentedProviders.js";

const terminalOptions = { authentication: { flows: ["terminal"] } } as const;

function terminalPrompt(attemptId: string, occurredAt: string) {
  return createAgentAuthenticationOutput({
    attemptId, occurredAt, status: "awaiting_user",
    interaction: { kind: "terminal", output: "Enter the login code", outputOffset: 0, acceptsInput: true },
  });
}

function completingLogin(instance: MaterializedAgentProviderInstance, complete: Promise<void>, cleanup: () => Promise<void>) {
  return withAuthentication(instance, (auth) => ({
    ...auth,
    async *start({ attemptId }) {
      const occurredAt = new Date().toISOString();
      try {
        yield terminalPrompt(attemptId, occurredAt);
        await complete;
        yield createAgentAuthenticationOutput({ attemptId, occurredAt, status: "completed" });
      } finally {
        await cleanup();
      }
    },
  }));
}

test("a completed login blocks native session creation until its reader cleanup settles", testOptions, async () => {
  const complete = Promise.withResolvers<void>();
  const cleaning = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { fake, host, instanceId, open } = await setup({
    fake: terminalOptions,
    modify: (instance) => completingLogin(instance, complete.promise, async () => {
      cleaning.resolve();
      await release.promise;
    }),
  });
  await startTerminalLogin(host, instanceId);
  complete.resolve();
  await cleaning.promise;

  const opening = observe(open());
  await setImmediate();
  const createdDuringCleanup = fake.snapshot().createdSessionIds;
  release.resolve();
  await setImmediate();
  const result = await opening.result;
  if (result.status === "rejected") assert.ok(hostError("agent_host_authentication_in_progress")(result.error));
  const session = result.status === "fulfilled" ? result.value : await open();
  assert.equal(session.sessionId, sessionId);
  assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId]);
  await session.close();
  await host.dispose();

  assert.deepEqual(createdDuringCleanup, [], "The provider created a session before the terminal login reader settled.");
});

test("an accepted cleanup cancel keeps ownership until the native login actually settles", testOptions, async () => {
  const canceled = Promise.withResolvers<void>();
  const retryAccepted = Promise.withResolvers<void>();
  const releaseNative = Promise.withResolvers<void>();
  const effects: string[] = [];
  let cancels = 0;
  const nativeWork = releaseNative.promise.then(() => { effects.push("native login settled"); });
  const { fake, host, instanceId, open } = await setup({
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
        const occurredAt = new Date().toISOString();
        try {
          yield terminalPrompt(attemptId, occurredAt);
          await canceled.promise;
          yield createAgentAuthenticationOutput({ attemptId, occurredAt, status: "canceled" });
        } finally {
          effects.push("reader cleanup failed");
          throw new Error("The login reader failed to reap its native login.");
        }
      },
      async cancel() {
        cancels += 1;
        if (cancels === 1) {
          canceled.resolve();
          return { status: "accepted" };
        }
        if (cancels === 2) {
          effects.push("native retry accepted");
          retryAccepted.resolve();
          return { status: "accepted" };
        }
        await nativeWork;
        return { status: "completed" };
      },
    })),
  });
  const flowId = await startTerminalLogin(host, instanceId);
  const cancellation = await observe(host.cancelAuthentication(instanceId, flowId)).result;
  assert.equal(cancellation.status, "rejected");
  assert.ok(cancellation.error instanceof AgentHostCleanupError);
  const retry = observe(cancellation.error.retryCleanup());
  await retryAccepted.promise;
  await setImmediate();
  const prematureRetry = retry.status() === "fulfilled";

  const opening = observe(open());
  await setImmediate();
  const createdDuringCleanup = fake.snapshot().createdSessionIds;
  const disposal = observe(host.dispose());
  await setImmediate();
  const disposedDuringCleanup = fake.snapshot().instanceDisposeCount;
  const prematureDisposal = disposal.status() === "fulfilled";
  releaseNative.resolve();
  await nativeWork;

  const outcome = await disposal.result;
  if (outcome.status === "rejected") {
    assert.ok(outcome.error instanceof AgentHostCleanupError);
    await outcome.error.retryCleanup();
  }
  assert.deepEqual({
    prematureRetry, createdDuringCleanup, disposedDuringCleanup, prematureDisposal,
  }, {
    prematureRetry: false, createdDuringCleanup: [], disposedDuringCleanup: 0, prematureDisposal: false,
  }, "An accepted native cancel must keep the login owner, session gate, and instance alive until settlement.");
  assert.equal((await opening.result).status, "rejected");
  assert.deepEqual(effects, ["reader cleanup failed", "native retry accepted", "native login settled", "instance disposed"]);
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
});

test("disposal closes the idle stream's native session so dependent login cleanup can finish", testOptions, async () => {
  const complete = Promise.withResolvers<void>();
  const cleaning = Promise.withResolvers<void>();
  const nativeClosed = Promise.withResolvers<void>();
  const effects: string[] = [];
  const { fake, host, instanceId, open } = await setup({
    fake: terminalOptions,
    modify: (instance) => withSession(completingLogin({
      ...instance,
      async dispose() {
        effects.push("instance disposed");
        await instance.dispose();
      },
    }, complete.promise, async () => {
      effects.push("login cleanup entered");
      cleaning.resolve();
      await nativeClosed.promise;
      effects.push("login cleanup settled");
    }), (native) => ({
      ...native,
      async close(input) {
        await native.close(input);
        effects.push("native session closed");
        nativeClosed.resolve();
      },
    })),
  });
  const session = await open();
  const stream = session.stream("Leave the stream paused.")[Symbol.asyncIterator]();
  const first = await stream.next();
  assert.equal(first.done, false);
  assert.equal(first.value.type, "turn.started");
  await startTerminalLogin(host, instanceId);
  complete.resolve();
  await cleaning.promise;

  const disposal = observe(host.dispose());
  assert.deepEqual(await within(disposal.result, 2_000,
    "Disposal stayed pending without closing the native session that login cleanup was waiting on."),
  { status: "fulfilled", value: undefined });
  assert.deepEqual(effects, ["login cleanup entered", "native session closed", "login cleanup settled", "instance disposed"]);
  assert.equal(fake.snapshot().closeCounts[sessionId], 1);
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
});
