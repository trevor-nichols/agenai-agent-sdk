// ------------------------------------------------------------------------------------------------
//                bindingObserverRejection.test.ts - Without a reporter, a binding observer's rejection is reported once - Dependencies: fake provider
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import {
  createAgentProviderRegistry, validateAgentProviderAdapter, type AgentProviderAdapter, type AgentProviderDriver,
} from "../src/index.js";
import { createFakeAgentProvider } from "../src/testing/index.js";
import { ACKNOWLEDGEMENT_CHANNEL, collectDiagnostics } from "./fixtures/diagnostics.js";
import { sessionInput } from "./fixtures/lateOperationOutput.js";

const routes = ["validated adapter", "registry"] as const;

/** A route without a reporter whose provider observes what the binding observer returns, as every provider does. */
async function open(route: (typeof routes)[number], received: unknown[], providerReports: string[]) {
  const fake = createFakeAgentProvider({ providerKey: `binding-observer-${route.replaceAll(" ", "-")}` });
  const observing = (adapter: AgentProviderAdapter): AgentProviderAdapter => ({ ...adapter,
    createSession: (input) => adapter.createSession({ ...input, onBindingCreated(binding) {
      const returned = input.onBindingCreated(binding);
      received.push(returned);
      void Promise.resolve(returned).catch(() => { providerReports.push("provider_application_callback_failed"); });
    } }) });
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: observing(instance.adapter) };
  } };
  if (route === "validated adapter") {
    const instance = await driver.materialize(fake.definition);
    return { providerKey: fake.definition.providerKey, dispose: async () => { await instance.dispose(); },
      adapter: validateAgentProviderAdapter(instance.capabilities, instance.adapter) };
  }
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] });
  return { providerKey: fake.definition.providerKey, dispose: async () => { await registry.dispose(); },
    adapter: registry.requireInstance(fake.definition.instanceId).adapter };
}

for (const route of routes) {
  test(`${route} without a reporter: a binding observer's rejection is published once and never reaches the provider`, async (t) => {
    const received: unknown[] = [];
    const providerReports: string[] = [];
    const opened = await open(route, received, providerReports);
    t.after(opened.dispose);
    const diagnostics = collectDiagnostics(ACKNOWLEDGEMENT_CHANNEL);
    t.after(() => { diagnostics.stop(); });
    const session = await opened.adapter.createSession(sessionInput(`binding-rejection:${route}`,
      { onBindingCreated: () => Promise.reject(new Error("The application's binding store rejected.")) }));
    const expected = { code: "async_acknowledgement_rejected", observer: "onBindingCreated", providerKey: opened.providerKey };
    try {
      await diagnostics.waitFor(expected);
      assert.equal(received.length, 1);
      assert.equal(await received[0], undefined);
    } finally { await session.close({ reason: "idle" }); }
    await diagnostics.drainQueuedDelivery();
    assert.deepEqual({ published: diagnostics.messages, providerReports }, { published: [expected], providerReports: [] });
  });

  test(`${route} without a reporter: the provider still receives an incidental value and a promise's fulfilment`, async () => {
    for (const [name, returned, expected] of [["value", "incidental", "incidental"], ["promise", Promise.resolve("fulfilled"), "fulfilled"]] as const) {
      const received: unknown[] = [];
      const providerReports: string[] = [];
      const opened = await open(route, received, providerReports);
      try {
        const session = await opened.adapter.createSession(sessionInput(`binding-value:${route}:${name}`, { onBindingCreated: () => returned }));
        assert.equal(received.length, 1);
        if (name === "value") assert.equal(received[0], returned);
        assert.equal(await received[0], expected);
        assert.deepEqual(providerReports, []);
        await session.close({ reason: "idle" });
      } finally { await opened.dispose(); }
    }
  });
}
