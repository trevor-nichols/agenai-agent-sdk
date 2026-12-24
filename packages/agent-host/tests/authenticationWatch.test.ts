// ------------------------------------------------------------------------------------------------
//                authenticationWatch.test.ts - Pending prompts cannot outlive a flow or an observer
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { createAgentAuthenticationOutput } from "@agen-ai/agent-runtime";

import { hostError, published, setup, testOptions, waitForNativeAbort, withAuthentication, within } from "./support/instrumentedProviders.js";

test("starting cancellation retires a device challenge for slow, live and new observers before the receipt", testOptions, async (t) => {
  const cancelEntered = Promise.withResolvers<void>();
  const releaseCancel = Promise.withResolvers<void>();
  const { host, instanceId } = await setup({
    fake: { authentication: { flows: ["device_code"] } },
    modify: (instance) => withAuthentication(instance, (auth) => ({
      ...auth,
      async cancel(input) {
        cancelEntered.resolve();
        await releaseCancel.promise;
        return auth.cancel(input);
      },
    })),
  });
  t.after(() => { releaseCancel.resolve(); return host.dispose(); });
  const slow = host.watchAuthentication(instanceId)[Symbol.asyncIterator]();
  const live = host.watchAuthentication(instanceId)[Symbol.asyncIterator]();
  t.after(async () => { await slow.return?.(); await live.return?.(); });
  assert.equal((await slow.next()).value.phase, "idle");
  const { flowId } = await host.startAuthentication(instanceId, { flow: "device_code" });
  assert.ok(flowId);
  await published(host, instanceId, (state) => state.phase === "waiting");
  assert.equal((await live.next()).value.interaction?.kind, "device_code");

  const cancel = host.cancelAuthentication(instanceId, flowId);
  await cancelEntered.promise;
  assert.equal((await slow.next()).value.phase, "starting");
  const queued = (await slow.next()).value;
  const attached = await published(host, instanceId, () => true);
  const update = await within(live.next(), 500, "An observer displaying the code must be told to clear it.");
  for (const state of [queued, attached, update.value, await host.getAuthentication(instanceId)]) {
    assert.equal(state.flowId, flowId);
    assert.equal(state.phase, "waiting");
    assert.equal(state.interaction, null);
    assert.equal(state.expiresAt, null);
  }
  releaseCancel.resolve();
  assert.equal((await cancel).phase, "canceled");
});

test("a slow observer keeps phase order without receiving a canceled device challenge", testOptions, async (t) => {
  const { host, instanceId } = await setup({ fake: { authentication: { flows: ["device_code"] } } });
  t.after(() => host.dispose());
  const watcher = host.watchAuthentication(instanceId)[Symbol.asyncIterator]();
  t.after(async () => { await watcher.return?.(); });
  assert.equal((await watcher.next()).value.phase, "idle");
  const started = await host.startAuthentication(instanceId, { flow: "device_code" });
  assert.ok(started.flowId);
  const waiting = await published(host, instanceId, (state) => state.phase === "waiting");
  assert.equal(waiting.interaction?.kind, "device_code");
  await host.cancelAuthentication(instanceId, started.flowId);
  assert.equal((await watcher.next()).value.phase, "starting");
  const stale = (await watcher.next()).value;
  assert.equal(stale.phase, "waiting");
  assert.equal(stale.interaction, null);
  assert.equal((await watcher.next()).value.phase, "canceled");
});

test("observer abort drops queued prompts but leaves the native login to its owner", testOptions, async (t) => {
  const { host, instanceId } = await setup({ fake: { authentication: { flows: ["device_code"] } } });
  t.after(() => host.dispose());
  const stop = new AbortController();
  const watcher = host.watchAuthentication(instanceId, stop.signal)[Symbol.asyncIterator]();
  await watcher.next();
  const started = await host.startAuthentication(instanceId, { flow: "device_code" });
  assert.ok(started.flowId);
  await published(host, instanceId, (state) => state.phase === "waiting");
  stop.abort();
  assert.equal((await watcher.next()).done, true);
  assert.equal((await host.getAuthentication(instanceId)).interaction?.kind, "device_code");
  await host.cancelAuthentication(instanceId, started.flowId);
});

test("native expiry removes the pending prompt and a replacement gets its own bounded deadline", testOptions, async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const refresh = Promise.withResolvers<void>();
  const rescue = new AbortController();
  let submitted = false;
  const { host, instanceId } = await setup({
    host: { limits: { authenticationTimeoutMs: 60_000 } },
    fake: { authentication: { flows: ["terminal"] } },
    modify: (instance) => withAuthentication(instance, (auth) => ({
      ...auth,
      async *start({ attemptId, signal }) {
        assert.ok(signal);
        const prompt = (offset: number, expiry: number) => createAgentAuthenticationOutput({
          attemptId, occurredAt: new Date().toISOString(), status: "awaiting_user",
          expiresAt: new Date(expiry).toISOString(),
          interaction: { kind: "terminal", output: "Login", outputOffset: offset, acceptsInput: true },
        });
        yield prompt(0, now + 1_000);
        await refresh.promise;
        yield prompt(10, now + 120_000);
        await waitForNativeAbort(signal, rescue.signal);
      },
      respond: () => { submitted = true; return { status: "completed" }; },
      cancel: () => ({ status: "canceled" }),
    })),
  });
  t.after(() => { refresh.resolve(); rescue.abort(); return host.dispose(); });
  const watcher = host.watchAuthentication(instanceId)[Symbol.asyncIterator]();
  t.after(async () => { await watcher.return?.(); });
  await watcher.next();
  const start = await host.startAuthentication(instanceId, { flow: "terminal" });
  assert.ok(start.flowId);
  const first = await published(host, instanceId, (state) => state.phase === "waiting");
  t.mock.timers.tick(1_001);
  assert.equal((await watcher.next()).value.phase, "starting");
  const stale = (await watcher.next()).value;
  assert.equal(stale.interaction, null);
  assert.equal(first.expiresAt, new Date(now + 1_000).toISOString());
  assert.equal((await host.getAuthentication(instanceId)).interaction, null);
  await assert.rejects(host.respondToAuthentication(instanceId, { flowId: start.flowId, input: { kind: "terminal", data: "late" } }),
    hostError("agent_host_authentication_input_unsupported"));
  assert.equal(submitted, false);
  refresh.resolve();
  const second = await published(host, instanceId, (state) => state.interaction?.kind === "terminal" && state.interaction.outputOffset === 10);
  assert.equal(second.expiresAt, start.expiresAt);
  await host.cancelAuthentication(instanceId, start.flowId);
});
