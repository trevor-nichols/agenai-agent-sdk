// ------------------------------------------------------------------------------------------------
//                issuedAbortReasons.test.ts - An abort reason the host handed a provider never returns as touched
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import type { AgentProviderDriver } from "@agen-ai/agent-runtime";

import { AgentHostError } from "../src/index.js";
import { fakeHost, settle } from "./fixtures.js";

test("a read the provider rejects with the host's own disposal reason, after attaching values to it, rejects with a fresh copy", async () => {
  const diagnostic = { provider: "diagnostic" };
  const callback = () => "provider callback";
  let entered = false;
  let reason: unknown;
  const { host, instanceId } = await fakeHost({ driver: (fake): AgentProviderDriver => ({ ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    const { configuration } = instance;
    if (configuration === undefined) throw new Error("The fake publishes its catalog.");
    return { ...instance, configuration: { ...configuration, listConfiguration: (input) => new Promise((_, reject) => {
      entered = true;
      input?.signal?.addEventListener("abort", () => {
        reason = input.signal!.reason;
        Object.assign(reason as object, { cause: diagnostic, callback, message: "provider text" });
        reject(reason);
      }, { once: true });
    }) } };
  } }) });
  const reading = host.listConfiguration(instanceId).then(() => null, (error: unknown) => error);
  for (let tick = 0; tick < 20 && !entered; tick += 1) await settle();
  await host.dispose();
  const rejection = await reading;
  assert.ok(rejection instanceof AgentHostError && rejection.code === "agent_host_disposed");
  assert.notEqual(rejection, reason);
  assert.deepEqual([Object.hasOwn(rejection, "cause"), Object.hasOwn(rejection, "callback")], [false, false]);
  assert.equal(rejection.message, "The agent host is disposed.");
});
