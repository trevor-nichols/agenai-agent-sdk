// ------------------------------------------------------------------------------------------------
//                automaticCloseJoin.test.ts - A caller that joins the runtime's own close reaches the provider - Dependencies: fake provider
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { parseAgentTurnId } from "@agen-ai/agent-protocol";
import {
  createAgentProviderRegistry, validateAgentProviderAdapter, type AgentProviderDriver, type AgentProviderSession,
} from "../src/index.js";
import { createFakeAgentProvider } from "../src/testing/index.js";
import { deferred } from "./fixtures/hostBindings/harness.js";
import { sessionInput } from "./fixtures/lateOperationOutput.js";

const routes = ["validated adapter", "registry"] as const;
const joiners = ["none", "stays", "leaves", "pre-aborted"] as const;

/** A route whose provider close records the signal of each call and is held until `release`. */
async function open(route: (typeof routes)[number]) {
  const fake = createFakeAgentProvider();
  const signals: (AbortSignal | undefined)[] = [];
  const entered = deferred<void>();
  const release = deferred<void>();
  const hold = (session: AgentProviderSession): AgentProviderSession => ({ ...session,
    async close(input) {
      signals.push(input.signal);
      entered.resolve();
      await release.promise;
      const { signal: _signal, ...close } = input;
      return session.close(close);
    } });
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, async createSession(input) { return hold(await instance.adapter.createSession(input)); } } };
  } };
  if (route === "validated adapter") {
    const instance = await driver.materialize(fake.definition);
    return { signals, entered: entered.promise, release: () => release.resolve(), dispose: async () => { await instance.dispose(); },
      adapter: validateAgentProviderAdapter(instance.capabilities, instance.adapter) };
  }
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] });
  return { signals, entered: entered.promise, release: () => release.resolve(), dispose: async () => { await registry.dispose(); },
    adapter: registry.requireInstance(fake.definition.instanceId).adapter };
}

for (const route of routes) for (const joiner of joiners) {
  test(`${route}: a turn reader returned mid-turn starts the runtime's own close; an explicit caller ${joiner === "none" ? "never joins" : joiner === "pre-aborted" ? "joins with its signal already aborted" : `joins and ${joiner}`}`, async () => {
    const opened = await open(route);
    try {
      const session = await opened.adapter.createSession(sessionInput(`automatic-close:${route}:${joiner}`));
      const reader = session.startTurn({ turnId: parseAgentTurnId(`automatic-close:${joiner}`), interactionMode: "default",
        parts: [{ type: "text", text: "Run until the reader leaves." }] }).outputs[Symbol.asyncIterator]();
      assert.equal((await reader.next()).done, false);
      await reader.return!();
      await opened.entered;
      // The runtime's own close gives the provider an observation that stays live while no explicit caller has left.
      const observation = opened.signals[0];
      assert.ok(observation);
      assert.equal(observation.aborted, false);
      const caller = new AbortController();
      if (joiner === "pre-aborted") caller.abort(new Error("Left before asking."));
      const joined = joiner === "none" ? undefined
        : Promise.resolve(session.close({ reason: "other", signal: caller.signal })).then((value) => ({ value }), (error: unknown) => ({ error }));
      if (joiner === "leaves") caller.abort(new Error("The member stopped waiting for close."));
      await setImmediate();
      assert.equal(observation.aborted, joiner === "leaves");
      if (joiner === "leaves" || joiner === "pre-aborted") assert.deepEqual(await joined, { error: caller.signal.reason });
      opened.release();
      if (joiner === "stays") assert.deepEqual(await joined, { value: undefined });
      assert.equal(await session.close({ reason: "idle" }), undefined);
      assert.equal(opened.signals.length, 1);
      assert.equal(observation.aborted, joiner === "leaves");
    } finally { opened.release(); await opened.dispose(); }
  });
}
