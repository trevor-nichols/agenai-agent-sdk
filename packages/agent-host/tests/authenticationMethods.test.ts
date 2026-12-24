// ------------------------------------------------------------------------------------------------
//                authenticationMethods.test.ts - Native login selection and discovery ownership
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { AGENT_PROTOCOL_ID_MAX_LENGTH } from "@agen-ai/agent-protocol";
import type { AgentProviderAuthentication } from "@agen-ai/agent-runtime";

import type { AgentHost, AgentHostWithAuthenticationMethods, AgentProviderAuthenticationMethod } from "../src/index.js";
import { canary, hostError, observe, published, setup, testOptions, withAuthentication, within } from "./support/instrumentedProviders.js";

const personal = { flow: "device_code", methodId: "personal:device", label: "Personal account" } as const;
const work = { flow: "device_code", methodId: "work:device", label: "Work account" } as const;
const terminal = { flow: "terminal", methodId: "work:terminal", label: "Work in terminal" } as const;
const methods = [personal, work, terminal] as const satisfies readonly AgentProviderAuthenticationMethod[];
const unsupported = hostError("agent_host_authentication_flow_unsupported");
type ListMethods = Extract<AgentProviderAuthentication, { kind: "supported" }>["listMethods"];

async function methodHost(listMethods?: ListMethods, authenticationTimeoutMs = 30_000) {
  const starts: { flow: string; methodId: string | undefined }[] = [];
  const fixture = await setup({
    host: { limits: { authenticationTimeoutMs } },
    fake: { authentication: { flows: ["device_code", "terminal"] } },
    modify: (instance) => withAuthentication(instance, (auth) => ({
      ...auth,
      ...(listMethods === undefined ? {} : { listMethods }),
      start(input) {
        starts.push({ flow: input.flow, methodId: input.methodId });
        return auth.start(input);
      },
    })),
  });
  return { ...fixture, starts };
}

test("flow-only hosts remain usable and an unlisted method cannot reach a provider without discovery", async (t) => {
  const { host, instanceId, starts } = await methodHost();
  t.after(() => host.dispose());
  const { listAuthenticationMethods, ...original } = host satisfies AgentHostWithAuthenticationMethods;
  const legacy: AgentHost = original;
  assert.equal(await listAuthenticationMethods(instanceId), undefined);
  await assert.rejects(host.startAuthentication(instanceId, work), unsupported);
  const started = await legacy.startAuthentication(instanceId, { flow: "device_code" });
  assert.equal(started.phase, "starting");
  assert.deepEqual(starts, [{ flow: "device_code", methodId: undefined }]);
});

test("choosing the second method coalesces only identical requests and keeps stale input off the next login", testOptions, async (t) => {
  const { host, instanceId, starts } = await methodHost(() => methods);
  t.after(() => host.dispose());
  const offered = await host.listAuthenticationMethods(instanceId);
  assert.deepEqual(offered, methods);
  const { flow, methodId } = offered[1];
  await assert.rejects(host.startAuthentication(instanceId, { flow }), unsupported);
  assert.deepEqual(starts, []);
  const selected = { flow, methodId };
  const [first, repeated] = await Promise.all([
    host.startAuthentication(instanceId, selected),
    host.startAuthentication(instanceId, selected),
  ]);
  assert.ok(first.flowId);
  assert.equal(repeated.flowId, first.flowId);
  await published(host, instanceId, (state) => state.phase === "waiting");
  await assert.rejects(host.startAuthentication(instanceId, personal), hostError("agent_host_authentication_in_progress"));
  await assert.rejects(host.startAuthentication(instanceId, { flow }), hostError("agent_host_authentication_in_progress"));
  assert.deepEqual(starts, [selected]);
  await host.cancelAuthentication(instanceId, first.flowId);

  const next = await host.startAuthentication(instanceId, { flow: "terminal" });
  assert.notEqual(next.flowId, first.flowId);
  await published(host, instanceId, (state) => state.phase === "waiting");
  await assert.rejects(host.respondToAuthentication(instanceId, { flowId: first.flowId, input: { kind: "terminal", data: canary } }),
    hostError("agent_host_authentication_flow_unknown"));
  assert.deepEqual(starts, [selected, { flow: "terminal", methodId: terminal.methodId }]);
  assert.equal((await host.getAuthentication(instanceId)).flowId, next.flowId);
});

test("omitting a method honors the provider's explicit default while an explicit choice overrides it", testOptions, async (t) => {
  const choices = [personal, { ...work, defaultForFlow: true }] as const;
  const { host, instanceId, starts } = await methodHost(() => choices);
  t.after(() => host.dispose());
  assert.deepEqual(await host.listAuthenticationMethods(instanceId), choices);
  const implicit = await host.startAuthentication(instanceId, { flow: "device_code" });
  assert.ok(implicit.flowId);
  await published(host, instanceId, (state) => state.phase === "waiting");
  assert.equal((await host.startAuthentication(instanceId, work)).flowId, implicit.flowId);
  await host.cancelAuthentication(instanceId, implicit.flowId);
  await host.startAuthentication(instanceId, personal);
  assert.deepEqual(starts, [
    { flow: "device_code", methodId: work.methodId },
    { flow: "device_code", methodId: personal.methodId },
  ]);
});

test("start rechecks the current list and refuses stale, mismatched and empty selections before native login", async (t) => {
  let current: readonly AgentProviderAuthenticationMethod[] = methods;
  const { host, instanceId, starts } = await methodHost(() => current);
  t.after(() => host.dispose());
  assert.deepEqual(await host.listAuthenticationMethods(instanceId), methods);
  current = [personal, terminal];
  await assert.rejects(host.startAuthentication(instanceId, work), unsupported);
  await assert.rejects(host.startAuthentication(instanceId, { flow: "device_code", methodId: terminal.methodId }), unsupported);
  current = [];
  assert.deepEqual(await host.listAuthenticationMethods(instanceId), []);
  await assert.rejects(host.startAuthentication(instanceId, { flow: "device_code" }), unsupported);
  await assert.rejects(host.startAuthentication(instanceId, personal), unsupported);
  assert.deepEqual(starts, []);
  assert.equal((await host.getAuthentication(instanceId)).phase, "idle");
});

test("canceled reads, unknown instances and malformed identifiers fail before provider discovery or start", async (t) => {
  let reads = 0;
  const { host, instanceId, starts } = await methodHost(() => { reads += 1; return methods; });
  t.after(() => host.dispose());
  const reason = new Error(canary);
  await assert.rejects(host.listAuthenticationMethods(instanceId, AbortSignal.abort(reason)), (error) => error === reason);
  await assert.rejects(host.listAuthenticationMethods("fake:missing"), hostError("agent_host_instance_unknown"));
  for (const methodId of ["", " work:device", "work\u0000device", "x".repeat(AGENT_PROTOCOL_ID_MAX_LENGTH + 1)]) {
    await assert.rejects(host.startAuthentication(instanceId, { flow: "device_code", methodId }), unsupported);
  }
  await host.dispose();
  await assert.rejects(host.listAuthenticationMethods(instanceId), hostError("agent_host_disposed"));
  assert.equal(reads, 0);
  assert.deepEqual(starts, []);
});

test("failed or invalid discovery never falls back to flow-only dispatch or exposes provider diagnostics", async (t) => {
  let invalid = false;
  const { host, instanceId, starts } = await methodHost(() => {
    if (invalid) return [work, work];
    throw new Error(canary);
  });
  t.after(() => host.dispose());
  const failed = (error: unknown) => hostError("agent_host_provider_failed")(error)
    && !String(error).includes(canary) && !JSON.stringify(error).includes(canary);
  await assert.rejects(host.listAuthenticationMethods(instanceId), failed);
  await assert.rejects(host.startAuthentication(instanceId, { flow: "device_code" }), failed);
  invalid = true;
  await assert.rejects(host.listAuthenticationMethods(instanceId), failed);
  await assert.rejects(host.startAuthentication(instanceId, work), failed);
  assert.deepEqual(starts, []);
});

for (const operation of ["list", "start"] as const) {
  test(`disposal joins native discovery during ${operation} even when it returns a valid method late`, testOptions, async (t) => {
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const { host, instanceId, starts, fake } = await methodHost(async ({ signal } = {}) => {
      assert.ok(signal);
      entered.resolve(signal);
      await release.promise;
      return [work];
    });
    t.after(() => { release.resolve(); return host.dispose(); });
    const caller = new AbortController();
    const request = observe<unknown>(operation === "list"
      ? host.listAuthenticationMethods(instanceId, caller.signal)
      : host.startAuthentication(instanceId, work));
    const signal = await within(entered.promise, 1_000, "The provider never received discovery.");
    if (operation === "list") {
      const reason = new Error(canary);
      caller.abort(reason);
      const result = await within(request.result, 1_000, "Caller abort waited for native cleanup.");
      assert.equal(result.status, "rejected");
      assert.equal(result.error, reason);
      assert.equal(signal.aborted, true);
      assert.notEqual(signal.reason, reason);
    }
    const disposal = observe(host.dispose());
    await setImmediate();
    assert.equal(signal.aborted, true);
    assert.equal(disposal.status(), "pending");
    assert.equal(fake.snapshot().instanceDisposeCount, 0);
    release.resolve();
    assert.equal((await request.result).status, "rejected");
    assert.equal((await disposal.result).status, "fulfilled");
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
    assert.deepEqual(starts, []);
  });
}

test("an unresponsive login picker cannot block later commands or start after its deadline", testOptions, async (t) => {
  const release = Promise.withResolvers<void>();
  let blocked = true;
  const { host, instanceId, starts } = await methodHost(async () => {
    if (blocked) await release.promise;
    return [work];
  }, 50);
  t.after(() => { release.resolve(); return host.dispose(); });
  await assert.rejects(host.startAuthentication(instanceId, work), hostError("agent_host_authentication_failed"));
  blocked = false;
  const next = await host.startAuthentication(instanceId, work);
  assert.ok(next.flowId);
  release.resolve();
  await host.cancelAuthentication(instanceId, next.flowId);
  assert.deepEqual(starts, [{ flow: work.flow, methodId: work.methodId }]);
});
