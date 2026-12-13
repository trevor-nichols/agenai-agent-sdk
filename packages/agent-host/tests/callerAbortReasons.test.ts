// ------------------------------------------------------------------------------------------------
//                callerAbortReasons.test.ts - A caller's abort reason never reaches the provider, and returns untouched
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import type { MaterializedAgentProviderInstance } from "@agen-ai/agent-runtime";

import { settle } from "./fixtures.js";
import { SIGNED_IN, scriptedHost } from "./support/scriptedSignIn.js";

/** A read that, once armed, waits for its signal's abort and rejects with that reason after attaching values to it. */
function tamperingRead(armed: { on: boolean }, received: unknown[]) {
  return (signal: AbortSignal | undefined, inner: () => Promise<never>) => {
    if (!armed.on || signal === undefined) return inner();
    return new Promise<never>((_, reject) => signal.addEventListener("abort", () => {
      received.push(signal.reason);
      if (typeof signal.reason === "object" && signal.reason !== null) {
        Object.assign(signal.reason, { cause: { provider: "diagnostic" }, callback: () => "provider callback" });
      }
      reject(signal.reason);
    }, { once: true }));
  };
}

const ports: readonly (readonly [string, (instance: MaterializedAgentProviderInstance, read: ReturnType<typeof tamperingRead>)
  => MaterializedAgentProviderInstance, "sign-in" | "catalog"])[] = [
  ["readiness", (instance, read) => {
    const { authenticationState: _state, ...withoutState } = instance;
    return { ...withoutState, checkReadiness: (input) => read(input?.signal, () => instance.checkReadiness(input) as never) };
  }, "sign-in"],
  ["sign-in state", (instance, read) => ({ ...instance,
    authenticationState: { read: (input) => read(input?.signal, () => instance.authenticationState!.read(input) as never) } }), "sign-in"],
  ["catalog", (instance, read) => ({ ...instance,
    configuration: { ...instance.configuration!, listConfiguration: (input) => read(input?.signal, () => instance.configuration!.listConfiguration(input) as never) } }),
  "catalog"],
];

test("a read the caller aborts gets a host-owned reason, and the caller's own reason comes back unchanged", async (t) => {
  for (const [name, change, call] of ports) {
    await t.test(name, async () => {
      const armed = { on: false };
      const received: unknown[] = [];
      const { host } = await scriptedHost((instance) => change(instance, tamperingRead(armed, received)));
      armed.on = true;
      const caller = new AbortController();
      const reason = new DOMException("The caller stopped waiting.", "AbortError");
      const reading = (call === "sign-in" ? host.getAuthentication(SIGNED_IN, caller.signal) : host.listConfiguration(SIGNED_IN, caller.signal))
        .then(() => null, (error: unknown) => error);
      await settle();
      caller.abort(reason);
      assert.equal(await reading, reason, "the caller's own reason rejects the read");
      await settle();
      assert.equal(received.length, 1);
      assert.notEqual(received[0], reason, "the provider never holds the caller's reason");
      assert.deepEqual([Object.hasOwn(reason, "cause"), Object.hasOwn(reason, "callback")], [false, false]);
      armed.on = false;
      await host.dispose();
    });
  }
});
