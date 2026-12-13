// ------------------------------------------------------------------------------------------------
//                instanceFailureRecovery.test.ts - Error normalization, startup rollback and read cancellation
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";

import { agentCleanupOwed, type AgentCleanupOutcome } from "@agen-ai/agent-runtime";
import { createFakeAgentInstanceId, createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, AgentHostError, createAgentHost } from "../src/index.js";
import { canary, finishDisposal, observe, sessionId, setup, testOptions, withSession, within } from "./support/instrumentedProviders.js";

function containsProviderText(error: unknown) {
  return inspect(error, { showHidden: true, depth: null, customInspect: false }).includes(canary);
}

test("an error thrown by a provider's diagnostic getter stays outside the public cleanup error", testOptions, async () => {
  class NativeCloseError extends Error {
    get agentError(): never {
      throw new Error(canary);
    }
  }
  let closeAttempts = 0;
  let releaseSession: (() => Promise<void>) | undefined;
  let releaseInstance: (() => Promise<void>) | undefined;
  const { fake, host, open } = await setup({
    modify(instance) {
      releaseInstance = async () => { await instance.dispose(); };
      return withSession(instance, (session) => {
        releaseSession = async () => { await session.close({ reason: "error" }); };
        return {
          ...session,
          async close(input) {
            closeAttempts += 1;
            if (closeAttempts === 1) throw new NativeCloseError("First native close failed.");
            await session.close(input);
          },
        };
      });
    },
  });

  try {
    const session = await open();
    const closing = await observe(session.close()).result;
    assert.equal(closing.status, "rejected");
    assert.ok(closing.error instanceof AgentHostCleanupError);
    const leaked = containsProviderText(closing.error);
    const disposal = observe(host.dispose());
    await observe(within(disposal.result, 1_000, "Disposal did not settle after the later native close succeeded.")).result;
    const native = fake.snapshot();
    assert.deepEqual({
      leaked, disposal: disposal.status(), closeAttempts,
      nativeCloses: native.closeCounts[sessionId], instanceDisposals: native.instanceDisposeCount,
    }, { leaked: false, disposal: "fulfilled", closeAttempts: 2, nativeCloses: 1, instanceDisposals: 1 },
    "A throwing diagnostic getter must be sanitized without losing ownership of the failed close.");
  } finally {
    // A lost host owner cannot clean up the fixture. Release the fake ports only after observing the public result.
    if (fake.snapshot().closeCounts[sessionId] === undefined) await releaseSession?.();
    if (fake.snapshot().instanceDisposeCount === 0) await releaseInstance?.();
  }
});

test("partial host construction keeps a retry owner when instance rollback fails", testOptions, async () => {
  const fake = createFakeAgentProvider();
  const second = { ...fake.definition, instanceId: createFakeAgentInstanceId("startup-recovery:second") };
  const materializations: string[] = [];
  let disposeAttempts = 0;
  let fixtureRelease: (() => Promise<void>) | undefined;

  try {
    const creation = await observe(createAgentHost({
      instances: [fake.definition, second],
      drivers: [{
        ...fake.driver,
        async materialize(definition) {
          materializations.push(definition.instanceId);
          if (definition.instanceId === second.instanceId) throw new Error(canary);
          const instance = await fake.driver.materialize(definition);
          fixtureRelease = async () => { await instance.dispose(); };
          return {
            ...instance,
            async dispose() {
              disposeAttempts += 1;
              if (disposeAttempts === 1) throw new Error(canary);
              await instance.dispose();
            },
          };
        },
      }],
    })).result;
    assert.deepEqual(materializations, [fake.definition.instanceId, second.instanceId]);
    assert.equal(fake.snapshot().materializationCount, 1);
    assert.equal(disposeAttempts, 1);
    assert.equal(fake.snapshot().instanceDisposeCount, 0);
    assert.equal(creation.status, "rejected");
    assert.equal(containsProviderText(creation.error), false);
    assert.ok(creation.error instanceof AgentHostCleanupError, "Construction lost the retry owner for the first live instance.");
    await creation.error.retryCleanup();
    assert.equal(disposeAttempts, 2);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  } finally {
    await fixtureRelease?.();
  }
});

/** A host whose second instance fails to materialize; the first answers each disposal attempt with `answer`. */
async function partialConstruction(answer: (attempt: number) => AgentCleanupOutcome | "fail") {
  const fake = createFakeAgentProvider();
  const second = { ...fake.definition, instanceId: createFakeAgentInstanceId("startup-recovery:second") };
  const attempts = { count: 0 };
  let release: (() => Promise<void>) | undefined;
  const creation = await observe(createAgentHost({
    instances: [fake.definition, second],
    drivers: [{
      ...fake.driver,
      async materialize(definition) {
        if (definition.instanceId === second.instanceId) throw new Error(canary);
        const instance = await fake.driver.materialize(definition);
        release = async () => { await instance.dispose(); };
        return {
          ...instance,
          async dispose() {
            attempts.count += 1;
            const outcome = answer(attempts.count);
            if (outcome === "fail") throw new Error(canary);
            if (outcome) return outcome;
            await instance.dispose();
            return undefined;
          },
        };
      },
    }],
  })).result;
  return { fake, creation, attempts, release: () => release?.() };
}

test("a host construction retry that fails again keeps its owner and follows the registry's newer retry", testOptions, async () => {
  const { fake, creation, attempts, release } = await partialConstruction((attempt) => attempt <= 2 ? "fail" : undefined);
  try {
    assert.equal(creation.status, "rejected");
    assert.ok(creation.error instanceof AgentHostCleanupError);
    const again = await creation.error.retryCleanup().then(() => null, (failure: unknown) => failure);
    assert.ok(again instanceof AgentHostError);
    assert.equal(again.code, "agent_host_provider_failed");
    assert.equal(containsProviderText(again), false);
    assert.deepEqual([attempts.count, fake.snapshot().instanceDisposeCount], [2, 0]);
    await creation.error.retryCleanup();
    assert.deepEqual([attempts.count, fake.snapshot().instanceDisposeCount], [3, 1]);
    await creation.error.retryCleanup();
    assert.equal(attempts.count, 3);
  } finally {
    if (fake.snapshot().instanceDisposeCount === 0) await release();
  }
});

test("a host construction retry whose disposal is still owed stays incomplete, and a later retry drives it again", testOptions, async () => {
  const { fake, creation, attempts, release } = await partialConstruction((attempt) => attempt <= 2 ? agentCleanupOwed(["still stopping"]) : undefined);
  try {
    assert.equal(creation.status, "rejected");
    assert.ok(creation.error instanceof AgentHostCleanupError);
    assert.equal(attempts.count, 1);
    const owed = await creation.error.retryCleanup().then(() => null, (failure: unknown) => failure);
    assert.ok(owed instanceof AgentHostError);
    assert.equal(owed.code, "agent_host_provider_failed");
    assert.deepEqual([attempts.count, fake.snapshot().instanceDisposeCount], [2, 0]);
    await creation.error.retryCleanup();
    assert.deepEqual([attempts.count, fake.snapshot().instanceDisposeCount], [3, 1]);
  } finally {
    if (fake.snapshot().instanceDisposeCount === 0) await release();
  }
});

test("a synchronous caller abort during readiness entry rejects before native read cleanup", testOptions, async () => {
  const caller = new AbortController();
  const reason = new DOMException("Stop the sign-in state read.", "AbortError");
  const entered = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  let providerSawAbort = false;
  let nativeSettled = false;
  const { fake, host, instanceId } = await setup({
    modify: (instance) => {
      assert.equal(instance.authenticationState, undefined);
      return {
        ...instance,
        async checkReadiness({ signal } = {}) {
          caller.abort(reason);
          providerSawAbort = signal?.aborted === true;
          entered.resolve();
          await releaseRead.promise;
          nativeSettled = true;
          throw reason;
        },
      };
    },
  });

  const state = observe(host.getAuthentication(instanceId, caller.signal));
  try {
    await entered.promise;
    const outcome = await within(state.result, 400, "getAuthentication() missed the synchronous abort and waited for native readiness cleanup.")
      .finally(() => assert.equal(providerSawAbort, true));
    assert.equal(outcome.status, "rejected");
    assert.equal(outcome.error, reason);
    assert.equal(nativeSettled, false);
  } finally {
    releaseRead.resolve();
    await state.result;
    await finishDisposal(host);
  }
  assert.equal(nativeSettled, true);
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
});
