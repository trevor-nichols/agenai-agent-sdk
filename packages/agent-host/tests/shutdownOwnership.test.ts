// ------------------------------------------------------------------------------------------------
//                shutdownOwnership.test.ts - Session shutdown, record ownership and disposal ordering
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { createAgentProviderSessionCleanupError } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, createInMemoryAgentSessionStore } from "../src/index.js";
import { cwd, hostError, observe, sessionId, settlementMarginMs, setup, testOptions, withSession, within } from "./support/instrumentedProviders.js";

test("Close and disposal settle with the stream consumer paused after its first event", testOptions, async (t) => {
  for (const shutdown of ["close", "dispose"] as const) {
    await t.test(shutdown, async () => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const { fake, host, open } = await setup({ modify: (instance) => withSession(instance, (session) => ({
        ...session,
        async close(input) {
          entered.resolve();
          await release.promise;
          await session.close(input);
          closed.resolve();
        },
      })) });
      const session = await open();
      const iterator = session.stream("Read just the first event.")[Symbol.asyncIterator]();
      const first = await iterator.next();
      assert.equal(first.done, false);
      assert.equal(first.value.type, "turn.started");

      const stopping = observe(shutdown === "close" ? session.close() : host.dispose());
      await entered.promise;
      const whileClosing = stopping.status();
      release.resolve();
      await closed.promise;
      assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId]);
      assert.equal(fake.snapshot().closeCounts[sessionId], 1);
      assert.equal(whileClosing, "pending");
      const result = await within(stopping.result, settlementMarginMs,
        `${shutdown} stayed pending after native close settled while the stream consumer was idle.`);
      assert.deepEqual(result, { status: "fulfilled", value: undefined });
      await host.dispose();
      assert.equal(fake.snapshot().instanceDisposeCount, 1);
    });
  }
});

test("Closing during disposal joins native close and deletes the stored record", testOptions, async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const memory = createInMemoryAgentSessionStore();
  const deletions: string[] = [];
  const { fake, host, open } = await setup({
    host: { store: { ...memory, async delete(id, owner) { deletions.push(id); await memory.delete(id, owner); } } },
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      async close(input) {
        entered.resolve();
        await release.promise;
        await session.close(input);
      },
    })),
  });
  const session = await open();
  assert.equal((await memory.load(sessionId))?.sessionId, sessionId);

  const disposal = observe(host.dispose());
  await entered.promise;
  const close = observe(session.close());
  const beforeRelease = [disposal.status(), close.status(), await memory.load(sessionId)];
  release.resolve();

  assert.deepEqual(await Promise.all([disposal.result, close.result]), [
    { status: "fulfilled", value: undefined }, { status: "fulfilled", value: undefined },
  ]);
  assert.deepEqual(beforeRelease.slice(0, 2), ["pending", "pending"]);
  assert.ok(beforeRelease[2], "The record is retained while native close is pending.");
  assert.equal(fake.snapshot().closeCounts[sessionId], 1);
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
  assert.deepEqual(deletions, [sessionId], "An explicit close during disposal must still delete the record.");
  assert.equal(await memory.load(sessionId), null);
});

test("Failed opening keeps its record and id fence through owned native cleanup", testOptions, async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const memory = createInMemoryAgentSessionStore();
  const effects: string[] = [];
  let nativeLive = false;
  const { fake, host, instanceId, open } = await setup({
    host: { store: {
      ...memory,
      async save(record, expectedOwner) {
        effects.push("binding saved");
        await memory.save(record, expectedOwner);
      },
      async delete(id, owner) {
        effects.push(nativeLive ? "record deleted while native session was live" : "record deleted after native close");
        await memory.delete(id, owner);
      },
    } },
    modify(instance) {
      const adapter = instance.adapter;
      return { ...instance, adapter: { ...adapter, async createSession(input) {
        nativeLive = true;
        const session = await adapter.createSession(input);
        throw createAgentProviderSessionCleanupError({
          providerKey: instance.capabilities.providerKey,
          openingInput: input,
          errors: [new Error("Native setup failed after binding.")],
          async retryCleanup() {
            entered.resolve();
            await release.promise;
            await session.close({ reason: "error" });
            nativeLive = false;
            effects.push("native session closed");
          },
        });
      } } };
    },
  });

  const opening = await observe(open()).result;
  assert.equal(opening.status, "rejected");
  assert.ok(opening.error instanceof AgentHostCleanupError);
  const beforeRetry = await memory.load(sessionId);
  await assert.rejects(host.resumeSession(sessionId), hostError("agent_host_session_unsettled"));
  const cleanup = observe(opening.error.retryCleanup());
  await entered.promise;
  let duringRetry;
  try {
    duringRetry = await memory.load(sessionId);
    await assert.rejects(host.openSession({ instanceId, cwd, sessionId }), hostError("agent_host_session_unsettled"));
    await assert.rejects(host.resumeSession(sessionId), hostError("agent_host_session_unsettled"));
    assert.equal(nativeLive, true);
  } finally {
    release.resolve();
  }
  assert.deepEqual(await cleanup.result, { status: "fulfilled", value: undefined });
  await assert.rejects(host.resumeSession(sessionId), hostError("agent_host_session_unknown"));
  await host.dispose();

  assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId]);
  assert.deepEqual(fake.snapshot().resumedSessionIds, []);
  assert.equal(fake.snapshot().closeCounts[sessionId], 1);
  assert.deepEqual(effects, ["binding saved", "native session closed", "record deleted after native close"]);
  assert.equal(beforeRetry?.sessionId, sessionId);
  assert.deepEqual(duringRetry, beforeRetry);
  assert.equal(await memory.load(sessionId), null);
});

test("Disposal retains the instance until a transient native close failure is retried", testOptions, async () => {
  const enteredRetry = Promise.withResolvers<void>();
  const releaseRetry = Promise.withResolvers<void>();
  const effects: string[] = [];
  let closeAttempts = 0;
  const { fake, host, open } = await setup({ modify(instance) {
    return withSession({
      ...instance,
      async dispose() { effects.push("instance disposed"); await instance.dispose(); },
    }, (session) => ({
      ...session,
      async close(input) {
        closeAttempts += 1;
        if (closeAttempts === 1) {
          effects.push("close failed");
          throw new Error("The first native close failed.");
        }
        enteredRetry.resolve();
        await releaseRetry.promise;
        await session.close(input);
        effects.push("native session closed");
      },
    }));
  } });
  await open();

  const disposal = await observe(host.dispose()).result;
  assert.equal(disposal.status, "rejected");
  assert.ok(disposal.error instanceof AgentHostCleanupError);
  const beforeRetry = [...effects];
  const cleanup = observe(disposal.error.retryCleanup());
  await enteredRetry.promise;
  const whileClosing = cleanup.status();
  releaseRetry.resolve();
  assert.deepEqual(await cleanup.result, { status: "fulfilled", value: undefined });
  assert.equal(fake.snapshot().closeCounts[sessionId], 1);
  await host.dispose();

  assert.equal(whileClosing, "pending");
  assert.equal(closeAttempts, 2);
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
  assert.deepEqual(effects, ["close failed", "native session closed", "instance disposed"]);
  assert.deepEqual(beforeRetry, ["close failed"]);
});

test("Disposal joins an opening's selectable configuration read before disposing the instance", testOptions, async () => {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const effects: string[] = [];
  const { fake, host, instanceId } = await setup({ modify(instance) {
    const configuration = instance.configuration;
    assert.ok(configuration);
    return {
      ...instance,
      configuration: {
        ...configuration,
        async listConfiguration(input) {
          const catalog = await configuration.listConfiguration(input);
          effects.push("configuration read entered");
          reading.resolve();
          try {
            await release.promise;
            return catalog;
          } finally {
            effects.push("configuration read settled");
          }
        },
      },
      async dispose() { effects.push("instance disposed"); await instance.dispose(); },
    };
  } });

  const opening = observe(host.openSession({ instanceId, cwd, sessionId, configuration: { model: "fake-model-2" } }));
  await reading.promise;
  const disposal = observe(host.dispose());
  await setImmediate();
  const whileReading = [disposal.status(), opening.status()];
  release.resolve();
  const result = await opening.result;
  assert.deepEqual(await disposal.result, { status: "fulfilled", value: undefined });

  assert.deepEqual(fake.snapshot().createdSessionIds, []);
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
  assert.deepEqual(effects, ["configuration read entered", "configuration read settled", "instance disposed"]);
  assert.deepEqual(whileReading, ["pending", "pending"]);
  assert.equal(result.status, "rejected");
  assert.ok(hostError("agent_host_disposed")(result.error), String(result.error));
});
