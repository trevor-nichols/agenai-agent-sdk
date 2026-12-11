// ------------------------------------------------------------------------------------------------
//                storeLoadRecovery.test.ts - An uninspectable session store read failure must release the opening
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inspect, promisify } from "node:util";

import { AgentHostError, createInMemoryAgentSessionStore, type AgentSessionStore } from "../src/index.js";
import { canary, observe, sessionId, setup, testOptions } from "./support/instrumentedProviders.js";

const probeFlag = "--probe-store-load-recovery";

async function probe() {
  const backing = createInMemoryAgentSessionStore();
  const opaque = new Proxy(new Error(canary), { getPrototypeOf() { throw new Error(canary); } });
  let loads = 0;
  const store: AgentSessionStore = {
    async load(id) {
      loads += 1;
      if (loads === 1) throw opaque;
      return backing.load(id);
    },
    save: (record, expectedOwner) => backing.save(record, expectedOwner),
    delete: (id, owner) => backing.delete(id, owner),
  };
  const { fake, host, open } = await setup({ host: { store } });

  const first = await observe(open()).result;
  const second = await observe(open()).result;
  const leaked = first.status === "rejected" && (first.error === opaque ||
    inspect(first.error, { showHidden: true, depth: null, customInspect: false }).includes(canary));
  const secondResult = second.status === "rejected" && second.error !== opaque && second.error instanceof AgentHostError
    ? second.error.code : second.status;
  // An opening left in the registry can spin disposal in microtasks. Save the observations before joining it.
  process.stdout.write(`${JSON.stringify({
    first: first.status, leaked, second: secondResult, nativeOpens: fake.snapshot().createdSessionIds,
  })}\n`);
  await host.dispose();

  assert.equal(first.status, "rejected");
  assert.equal(leaked, false, "The opening exposed the opaque store rejection or its canary.");
  assert.equal(secondResult, "fulfilled", "The same session id was not reusable after the failed store load.");
  assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId]);
  assert.equal(fake.snapshot().closeCounts[sessionId], 1);
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
}

if (process.argv.includes(probeFlag)) {
  await probe();
} else {
  test("an uninspectable store load rejection is sanitized and releases the session id", { ...testOptions, timeout: 30_000 }, async () => {
    try {
      await promisify(execFile)(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), probeFlag], { timeout: 20_000 });
    } catch (error) {
      if (error instanceof Error && "killed" in error && error.killed && "stdout" in error && typeof error.stdout === "string") {
        assert.fail(`Disposal stalled after a rejected store load. Observed: ${error.stdout.trim()}`);
      }
      throw error;
    }
  });
}
