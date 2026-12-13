// ------------------------------------------------------------------------------------------------
//                dependentSettlement.test.ts - Login work that settles only once the host dispatches what it waits on
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { parseAgentInstanceId, type AgentError } from "@agen-ai/agent-protocol";
import { createAgentAuthenticationOutput, type AgentProviderAuthentication, type AgentProviderDriver } from "@agen-ai/agent-runtime";
import type { FakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, AgentHostError, type AgentHost, type AgentHostAuthenticationState } from "../src/index.js";
import { cwd, fakeHost, settle } from "./fixtures.js";

const KEYED = "fake:api-key";
const refusal: AgentError = { category: "provider", code: "fake_login_failed", message: "The login failed.", recovery: { kind: "retry" } };

type SupportedAuthentication = Extract<AgentProviderAuthentication, { kind: "supported" }>;

function withAuthentication(fake: FakeAgentProvider, change: (inner: SupportedAuthentication) => Partial<SupportedAuthentication>): AgentProviderDriver {
  return { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    const inner = instance.adapter.authentication;
    if (inner.kind !== "supported") throw new Error("Expected a login port.");
    return { ...instance, adapter: { ...instance.adapter, authentication: { ...inner, ...change(inner) } } };
  } };
}

async function signInHost(change: (inner: SupportedAuthentication) => Partial<SupportedAuthentication>) {
  return fakeHost({
    fake: { authentication: { flows: ["device_code", "terminal"], requireCredentials: true } },
    driver: (fake) => withAuthentication(fake, change),
    instances: (fake) => [{ ...fake.definition, instanceId: parseAgentInstanceId(KEYED), driverConfiguration: { apiKey: "sk-owned-key" } }],
  });
}

async function untilPhase(host: AgentHost, phase: AgentHostAuthenticationState["phase"]) {
  const controller = new AbortController();
  for await (const state of host.watchAuthentication(KEYED, controller.signal)) if (state.phase === phase) break;
  controller.abort();
}

/** `work`'s outcome, or `stalled` once `ms` pass; the timer is cleared either way. */
async function within(work: Promise<unknown>, ms: number): Promise<"fulfilled" | "rejected" | "stalled"> {
  const timer = new AbortController();
  try {
    return await Promise.race([work.then(() => "fulfilled" as const, () => "rejected" as const), delay(ms, "stalled" as const, { signal: timer.signal })]);
  } finally {
    timer.abort();
  }
}

const aborted = (signal: AbortSignal | undefined) => new Promise<void>((resolve) => {
  if (signal?.aborted === true) resolve();
  else signal?.addEventListener("abort", () => resolve(), { once: true });
});

test("a sign-out behind a cancel in flight waits for that attempt's ending, and is refused while the ending leaves it fenced", async () => {
  const firstReceipt = Promise.withResolvers<void>();
  let cancels = 0;
  let signOuts = 0;
  const { host } = await signInHost(() => ({
    async cancel() {
      cancels += 1;
      if (cancels > 1) return { status: "canceled" };
      await firstReceipt.promise;
      return { status: "failed", error: refusal };
    },
    async signOut() { signOuts += 1; return { status: "completed" }; },
  }));
  const started = await host.startAuthentication(KEYED, { flow: "terminal" });
  await untilPhase(host, "waiting");
  const canceling = host.cancelAuthentication(KEYED, started.flowId!).catch((error: unknown) => error);
  await settle();
  const signingOut = host.signOut(KEYED).catch((error: unknown) => error);
  await settle();
  assert.equal(signOuts, 0, "The sign-out reached the harness while the attempt's cancel was in flight.");
  firstReceipt.resolve();
  assert.ok((await canceling) instanceof AgentHostError);
  assert.ok((await signingOut) instanceof AgentHostCleanupError, "The sign-out ran past the fence the attempt's ending left.");
  assert.equal(signOuts, 0);
  await host.dispose();
});

test("a new login and a sign-out each abort the ended attempt's reader, which finishes only on that abort", async (t) => {
  const cases = [
    ["a new login", (host: AgentHost) => host.startAuthentication(KEYED, { flow: "device_code" })],
    ["a sign-out", (host: AgentHost) => host.signOut(KEYED)],
  ] as const;
  for (const [name, act] of cases) {
    await t.test(name, async () => {
      let attempts = 0;
      const { host } = await signInHost((inner) => ({ async *start(input) {
        attempts += 1;
        if (attempts > 1) return yield* inner.start(input);
        yield createAgentAuthenticationOutput({ attemptId: input.attemptId, status: "failed", occurredAt: new Date().toISOString(), error: refusal });
        await aborted(input.signal);
      } }));
      await host.startAuthentication(KEYED, { flow: "device_code" });
      await untilPhase(host, "failed");
      assert.notEqual(await within(act(host), 2_000), "stalled");
      await host.dispose();
    });
  }
});

test("a login queued behind typed input starts only after the previous attempt's cancel settles", async () => {
  const canceling = Promise.withResolvers<void>();
  const released = new Map<string, () => void>();
  let starts = 0;
  const { host } = await signInHost((inner) => ({
    start: (input) => { starts += 1; return inner.start(input); },
    respond: async (input) => {
      await new Promise<void>((resolve) => released.set(input.attemptId, resolve));
      return { status: "failed", error: refusal };
    },
    cancel: async (input) => {
      released.get(input.attemptId)?.();
      await canceling.promise;
      return { status: "canceled" };
    },
  }));
  const first = await host.startAuthentication(KEYED, { flow: "terminal" });
  await untilPhase(host, "waiting");
  const responding = host.respondToAuthentication(KEYED, { flowId: first.flowId!, input: { kind: "terminal", data: "typed\n" } }).catch(() => undefined);
  await settle();
  const second = host.startAuthentication(KEYED, { flow: "device_code" });
  await settle();
  const cancel = host.cancelAuthentication(KEYED, first.flowId!);
  await settle();
  assert.equal(starts, 1, "a new login overlapped the previous attempt's cancel");
  canceling.resolve();
  await cancel;
  await responding;
  assert.notEqual((await second).flowId, first.flowId);
  assert.equal(starts, 2);
  await host.dispose();
});

test("a sign-out command and a fence's retry join one confirmation, and one that stays unsettled keeps the sign-in fenced", async () => {
  const receipts: ((status: "completed" | "accepted") => void)[] = [];
  let calls = 0;
  const { host } = await signInHost(() => ({ signOut: async () => {
    calls += 1;
    if (calls === 1) return { status: "accepted" };
    if (calls > 2) return { status: "completed" };
    return { status: await new Promise<"completed" | "accepted">((resolve) => receipts.push(resolve)) };
  } }));
  const cleanup = await host.signOut(KEYED).then(() => null, (error: unknown) => error);
  assert.ok(cleanup instanceof AgentHostCleanupError);
  const again = host.signOut(KEYED);
  const retried = cleanup.retryCleanup();
  retried.catch(() => undefined);
  for (let tick = 0; tick < 50 && receipts.length < 1; tick += 1) await settle();
  await settle();
  assert.deepEqual([receipts.length, calls], [1, 2], "the command and the retry joined one native confirmation");
  receipts[0]!("accepted");
  assert.deepEqual((await Promise.allSettled([again, retried])).map((each) => each.status), ["rejected", "rejected"]);
  await assert.rejects(host.openSession({ instanceId: KEYED, cwd }), (error: unknown) =>
    error instanceof AgentHostCleanupError || (error instanceof AgentHostError && error.code === "agent_host_authentication_in_progress"));
  await host.dispose();
  assert.equal(calls, 3, "disposal confirms the sign-out its fence still owns");
});
