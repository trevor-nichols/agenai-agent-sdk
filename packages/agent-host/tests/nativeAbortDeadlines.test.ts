// ------------------------------------------------------------------------------------------------
//                nativeAbortDeadlines.test.ts - Fresh request deadlines and shutdown-aborted reads
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import {
  hostError,
  observe,
  refusal,
  sessionId,
  settlementMarginMs,
  setup,
  testOptions,
  waitForNativeAbort,
  withAuthentication,
  withSession,
  within,
} from "./support/instrumentedProviders.js";

test("a fallback cancel gets a fresh native deadline after the selected answer times out", testOptions, async () => {
  const requestTimeoutMs = 25;
  const fixtureCleanup = new AbortController();
  const signals: AbortSignal[] = [];
  const effects: string[] = [];
  const { fake, host, open } = await setup({
    host: { limits: { requestTimeoutMs } },
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      startTurn(input) {
        return { ...session.startTurn(input), async resolveRequest({ resolution, signal }) {
          assert.ok(signal);
          signals.push(signal);
          effects.push(`${resolution.disposition} entered with ${signal.aborted ? "aborted" : "live"} signal`);
          if (!await waitForNativeAbort(signal, fixtureCleanup.signal)) throw new Error("Fixture stopped the native resolver after verification.");
          effects.push(`${resolution.disposition} aborted`);
          return { status: "rejected", requestState: "pending", error: refusal("native_response_timed_out") };
        } };
      },
    })),
  });
  const session = await open();
  const run = observe(session.run("Select the native approval option.", {
    async onRequest(request) {
      assert.equal(request.requestKind, "approval");
      return {
        requestKind: "approval", requestId: request.requestId, disposition: "selected", optionId: request.options[0]!.optionId,
      };
    },
  }));

  try {
    const result = await within(run.result, 2 * requestTimeoutMs + settlementMarginMs,
      "The fallback cancel never received its own deadline abort, and run() stayed pending.")
      .finally(() => {
        assert.deepEqual(effects.slice(0, 3), ["selected entered with live signal", "selected aborted", "canceled entered with live signal"]);
      });
    assert.deepEqual(effects, ["selected entered with live signal", "selected aborted", "canceled entered with live signal", "canceled aborted"]);
    assert.notEqual(signals[0], signals[1]);
    if (result.status === "rejected") assert.ok(hostError("agent_host_request_unsettled")(result.error), String(result.error));
    else assert.ok(result.value.outcome === "canceled" || result.value.outcome === "failed");

    const native = fake.snapshot();
    assert.equal(native.turnIds.length, 1);
    assert.ok(native.interruptedTurnIds.includes(native.turnIds[0]!) || native.closeCounts[sessionId] === 1);
  } finally {
    fixtureCleanup.abort();
    await run.result;
    await host.dispose();
  }
});

async function observeReadOnShutdown(operation: "sign-out" | "opening preflight") {
  const fixtureCleanup = new AbortController();
  const entered = Promise.withResolvers<void>();
  const effects: string[] = [];
  const read = async ({ signal }: { signal?: AbortSignal } = {}): Promise<never> => {
    assert.ok(signal);
    effects.push("read entered");
    entered.resolve();
    if (await waitForNativeAbort(signal, fixtureCleanup.signal)) {
      effects.push("read observed host abort");
      throw signal.reason;
    }
    throw new Error("Fixture stopped the read after verification.");
  };
  const { fake, host, instanceId, open } = await setup({
    fake: { authentication: { flows: ["terminal"] } },
    modify: (instance) => operation === "opening preflight"
      ? { ...instance, configuration: { listConfiguration: read } }
      : withAuthentication({ ...instance, authenticationState: { read } }, (auth) => ({
          ...auth,
          signOut() {
            effects.push("native sign-out");
            return { status: "completed" };
          },
        })),
  });
  const work = operation === "sign-out" ? observe(host.signOut(instanceId)) : observe(open());
  if (operation === "opening preflight") await entered.promise;
  const dispose = observe(host.dispose());
  let outcome;
  try {
    outcome = await observe(within(Promise.all([work.result, dispose.result]), 1_000,
      `Disposal or ${operation} stayed pending without a provider read abort.`)).result;
    return {
      status: outcome.status,
      message: outcome.status === "rejected" ? String(outcome.error) : undefined,
      disposed: dispose.status(),
      effects: [...effects],
      created: fake.snapshot().createdSessionIds,
    };
  } finally {
    fixtureCleanup.abort();
    await Promise.all([work.result, dispose.result]);
  }
}

test("disposal aborts the provider reads for sign-out and opening preflight", testOptions, async () => {
  const [signOut, preflight] = await Promise.all([observeReadOnShutdown("sign-out"), observeReadOnShutdown("opening preflight")]);
  assert.deepEqual([signOut, preflight], [
    {
      status: "fulfilled", message: undefined, disposed: "fulfilled",
      effects: ["native sign-out", "read entered", "read observed host abort"], created: [],
    },
    {
      status: "fulfilled", message: undefined, disposed: "fulfilled",
      effects: ["read entered", "read observed host abort"], created: [],
    },
  ], "The host must abort both owned reads and finish disposal before fixture cleanup.");
});
