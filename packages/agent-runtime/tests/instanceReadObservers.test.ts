// ------------------------------------------------------------------------------------------------
//                instanceReadObservers.test.ts - Read outcomes are independent of settlement observers
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createAgentProviderRegistry } from "../src/index.js";
import { createFakeAgentProvider } from "../src/testing/index.js";

const probeFlag = "--probe-read-settlement-observers";

async function probe() {
  const fake = createFakeAgentProvider();
  const registry = await createAgentProviderRegistry({ drivers: [fake.driver], definitions: [fake.definition] });
  const port = registry.requireInstance(fake.definition.instanceId).configuration;
  assert.ok(port);
  const calls: string[] = [];
  const unhandled: string[] = [];
  const uncaught: string[] = [];
  const onRejection = (error: unknown) => { unhandled.push(String(error)); };
  const onException = (error: Error) => { uncaught.push(error.message); };
  process.on("unhandledRejection", onRejection);
  process.on("uncaughtException", onException);
  try {
    const sync = await port.listConfiguration({
      onProviderSettled() {
        calls.push("sync observer");
        throw new Error("Sync settlement observer failed.");
      },
    });
    const asyncCatalog = await port.listConfiguration({
      async onProviderSettled() {
        calls.push("async observer");
        throw new Error("Async settlement observer failed.");
      },
    });
    await setImmediate();
    await setImmediate();

    assert.deepEqual(sync.fields.map((field) => field.key), ["model"]);
    assert.deepEqual(asyncCatalog, sync);
    assert.deepEqual(calls, ["sync observer", "async observer"]);
    assert.deepEqual({ unhandled, uncaught }, { unhandled: [], uncaught: [] },
      "Settlement observer failures must never escape the instance read.");
  } finally {
    process.off("unhandledRejection", onRejection);
    process.off("uncaughtException", onException);
    await registry.dispose();
  }
}

if (process.argv.includes(probeFlag)) {
  await probe();
} else {
  test("throwing and rejecting settlement observers cannot fail a configuration read or escape it", async () => {
    // Node's test runner independently treats process-level async errors as test failures.
    const run = promisify(execFile);
    await run(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), probeFlag], { timeout: 30_000 });
  });
}
