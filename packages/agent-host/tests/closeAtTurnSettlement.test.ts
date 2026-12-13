// ------------------------------------------------------------------------------------------------
//                closeAtTurnSettlement.test.ts - A failed close landing anywhere in a turn's settlement is dispatched once
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentHostCleanupError, createAgentHost } from "../src/index.js";
import { createLatches, settle } from "./support/exhaustive/latches.js";
import { fakeDriver } from "./support/exhaustive/scriptedDriver.js";
import { scriptedSessions } from "./support/exhaustive/turnProvider.js";

/** Well past the microtasks the runtime and the host take to settle a completed turn, so teardown lands before, in and after it. */
const OFFSETS = 40;

const microtasks = async (count: number) => { for (let index = 0; index < count; index += 1) await Promise.resolve(); };

async function teardownAt(offset: number, teardown: "close" | "dispose") {
  const latches = createLatches();
  const { sessions, wrap } = scriptedSessions(latches, { holdCleanup: false, holdOpen: false, dispatched: () => {} });
  const { driver, definition } = fakeDriver(undefined, (instance) => ({ ...instance, adapter: wrap(instance.adapter) }));
  const host = await createAgentHost({ drivers: [driver], instances: [definition] });
  const session = await host.openSession({ instanceId: definition.instanceId, cwd: "/workspace/settlement" });
  const run = session.run("Run the turn.").catch((error: unknown) => error);
  await settle();
  latches.find("pull")!.release("complete");
  await microtasks(offset);
  const tearing = (teardown === "close" ? session.close() : host.dispose()).then(() => undefined, (error: unknown) => error);
  await settle();
  latches.find("close")!.release("fail");
  await settle();
  const closesBeforeRetry = sessions[0]!.closes;
  const owner = await tearing;
  if (owner instanceof AgentHostCleanupError) {
    const retrying = owner.retryCleanup();
    await settle();
    latches.pending.find((latch) => latch.kind === "close")?.release("succeed");
    await retrying;
  }
  await run;
  await host.dispose();
  return { closesBeforeRetry, owner, closed: sessions[0]!.closed, closes: sessions[0]!.closes };
}

test("a failed close landing at any microtask of a completed turn's settlement is dispatched once until its owner retries", async () => {
  for (const teardown of ["close", "dispose"] as const) {
    for (let offset = 0; offset <= OFFSETS; offset += 1) {
      const { closesBeforeRetry, owner, closed, closes } = await teardownAt(offset, teardown);
      const at = `${teardown} ${offset} microtasks after the last pull`;
      assert.equal(closesBeforeRetry, 1, `${at}: a second native close before the owner's retry.`);
      assert.ok(owner instanceof AgentHostCleanupError, `${at}: the failed close exposed no cleanup owner.`);
      assert.deepEqual({ closed, closes }, { closed: true, closes: 2 }, `${at}: the owner's retry did not close once more.`);
    }
  }
});
