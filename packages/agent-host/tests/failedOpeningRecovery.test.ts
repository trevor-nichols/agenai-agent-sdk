// ------------------------------------------------------------------------------------------------
//                failedOpeningRecovery.test.ts - Retrying and fencing a failed opening's native close
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, AgentHostError, createInMemoryAgentSessionStore, type AgentSessionStore } from "../src/index.js";
import { finishDisposal, observe, sessionId, setup, testOptions, withAuthentication, withSession } from "./support/instrumentedProviders.js";

async function openingWithFailedSaveAndClose() {
  const saving = Promise.withResolvers<void>();
  const nativeOpened = Promise.withResolvers<void>();
  const failSave = Promise.withResolvers<void>();
  const memory = createInMemoryAgentSessionStore();
  const store: AgentSessionStore = {
    ...memory,
    async save(record, expectedOwner) {
      saving.resolve();
      await failSave.promise;
      // The save failed before it could commit.
      if (record.sessionId === sessionId) throw new Error("The store rejected the opening before saving its record.");
      await memory.save(record, expectedOwner);
    },
    delete: (id, owner) => memory.delete(id, owner),
  };
  const effects: string[] = [];
  const nativeLogins: string[] = [];
  let closeAttempts = 0;
  const fixture = await setup({
    fake: { authentication: { flows: ["terminal"] } },
    host: { store },
    modify: (instance) => withSession(withAuthentication({
      ...instance,
      async dispose() {
        effects.push("instance disposed");
        await instance.dispose();
      },
    }, (auth) => ({
      ...auth,
      async *start({ attemptId }) {
        nativeLogins.push(attemptId);
        yield createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt: new Date().toISOString() });
      },
    })), (session) => {
      effects.push("native session opened");
      nativeOpened.resolve();
      return {
        ...session,
        async close(input) {
          closeAttempts += 1;
          if (closeAttempts === 1) {
            effects.push("native close failed");
            throw new Error("The first native close transiently failed.");
          }
          await session.close(input);
          effects.push("native close confirmed");
        },
      };
    }),
  });
  return {
    ...fixture, ready: Promise.all([saving.promise, nativeOpened.promise]), failSave, memory, effects, nativeLogins,
    closeAttempts: () => closeAttempts,
  };
}

test("the next disposal retries a native close after an opening's held save rejects", testOptions, async () => {
  const { fake, host, open, ready, failSave, effects, closeAttempts, memory } = await openingWithFailedSaveAndClose();
  const opening = observe(open());
  try {
    await ready;
    const first = host.dispose();
    failSave.resolve();

    let firstError: unknown;
    try {
      await first;
    } catch (error) {
      firstError = error;
    }
    const second = await observe(host.dispose()).result;
    const attemptsBeforeFurtherCleanup = closeAttempts();
    const effectsBeforeFurtherCleanup = [...effects];

    if (firstError !== undefined) assert.ok(firstError instanceof AgentHostCleanupError);
    assert.equal((await opening.result).status, "rejected");
    assert.deepEqual({
      disposal: second.status, attempts: attemptsBeforeFurtherCleanup, effects: effectsBeforeFurtherCleanup,
    }, {
      disposal: "fulfilled", attempts: 2,
      effects: ["native session opened", "native close failed", "native close confirmed", "instance disposed"],
    }, "The immediate next dispose() must issue a second native close and settle.");
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    assert.equal(await memory.load(sessionId), null);
  } finally {
    failSave.resolve();
    await opening.result;
    await finishDisposal(host);
  }
});

test("a failed native rollback close bars login while the uninstalled session is live", testOptions, async () => {
  const { fake, host, instanceId, open, ready, failSave, effects, closeAttempts, nativeLogins } = await openingWithFailedSaveAndClose();
  const opening = observe(open());
  try {
    await ready;
    failSave.resolve();
    const failed = await opening.result;
    assert.equal(failed.status, "rejected");
    assert.ok(failed.error instanceof AgentHostCleanupError);
    assert.deepEqual([...effects], ["native session opened", "native close failed"]);
    assert.equal(fake.snapshot().closeCounts[sessionId], undefined);

    const login = observe(host.startAuthentication(instanceId, { flow: "terminal" }));
    await setImmediate();
    const loginsBeforeClose = [...nativeLogins];
    await failed.error.retryCleanup();
    const result = await login.result;
    if (result.status === "rejected") assert.ok(result.error instanceof AgentHostError || result.error instanceof AgentHostCleanupError);

    assert.equal(closeAttempts(), 2);
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    assert.deepEqual(loginsBeforeClose, [], "The provider started a login beside a live session whose opening had failed.");
  } finally {
    failSave.resolve();
    await opening.result;
    await finishDisposal(host);
  }
});
