// ------------------------------------------------------------------------------------------------
//                storedResumeSignOut.test.ts - A sign-out waits for a stored resume to hand its record back
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { createAgentHost } from "../src/index.js";
import { createLatches, settle } from "./support/exhaustive/latches.js";
import { LOGIN_VALUES, scriptedLogin } from "./support/exhaustive/loginProvider.js";
import { fakeDriver } from "./support/exhaustive/scriptedDriver.js";
import { latchedStore } from "./support/exhaustive/sharedStore.js";
import { scriptedSessions } from "./support/exhaustive/turnProvider.js";

const STORED = "session:stored";

/** A record an earlier host stored and left, every write held, and a second host on the same driver and store. */
async function seeded() {
  const latches = createLatches();
  const { install } = scriptedLogin(latches, "authenticated", { dispatched: () => {}, validating: () => {}, values: (kind) => LOGIN_VALUES[kind] });
  const { wrap } = scriptedSessions(latches, { holdCleanup: false, holdOpen: true, dispatched: () => {} });
  const { store, records } = latchedStore(latches, true);
  const { driver, definition } = fakeDriver({ authentication: { flows: ["terminal"] } }, (instance) => install({ ...instance, adapter: wrap(instance.adapter) }));
  const release = async (kind: string, value: string) => {
    await settle();
    latches.pending.find((latch) => latch.kind === kind)!.release(value);
    await settle();
  };
  const earlier = await createAgentHost({ drivers: [driver], instances: [definition], store });
  const seeding = earlier.openSession({ instanceId: definition.instanceId, cwd: "/workspace/stored", sessionId: STORED });
  await release("open", "ok");
  await release("save", "ok");
  await seeding;
  const disposing = earlier.dispose();
  await release("close", "succeed");
  await disposing;
  const owner = (await records.load(STORED))!.owner;
  const host = await createAgentHost({ drivers: [driver], instances: [definition], store });
  const read = host.getAuthentication(definition.instanceId);
  await release("read", "ok");
  await read;
  return { latches, records, release, owner, host, instanceId: definition.instanceId };
}

test("a sign-out settles only once a stored resume it overlapped has restored the record's previous owner", async () => {
  const { latches, records, release, owner, host, instanceId } = await seeded();
  const resuming = host.resumeSession(STORED).then(() => "installed", () => "refused");
  await release("save", "ok");
  assert.ok(latches.pending.some((latch) => latch.kind === "open"), "The native resume is held.");
  let signedOut = false;
  const signingOut = host.signOut(instanceId).then(() => { signedOut = true; });
  await release("sign_out", "completed");
  await release("read", "ok");
  await release("open", "fail");
  assert.ok(latches.pending.some((latch) => latch.kind === "save"), "The conditional save restoring the previous owner is held.");
  assert.notEqual((await records.load(STORED))!.owner, owner, "The resume's own owner is still stored.");
  assert.equal(signedOut, false, "The sign-out settled while the resume still owned the record.");
  await release("save", "ok");
  assert.equal(await resuming, "refused");
  await signingOut;
  assert.equal((await records.load(STORED))!.owner, owner);
  await host.dispose();
});

test("a stored resume refused at install during a sign-out closes its native session and hands the record back", async () => {
  const { latches, records, release, owner, host, instanceId } = await seeded();
  const resuming = host.resumeSession(STORED).then(() => "installed", () => "refused");
  await release("save", "ok");
  const signingOut = host.signOut(instanceId).catch(() => undefined);
  await settle();
  assert.ok(latches.pending.some((latch) => latch.kind === "sign_out"), "The native sign-out is in flight.");
  await release("open", "ok");
  await release("close", "succeed");
  for (let round = 0; round < 10 && latches.pending.some((latch) => latch.kind === "save"); round += 1) await release("save", "ok");
  await release("sign_out", "completed");
  for (let round = 0; round < 10 && latches.pending.length > 0; round += 1) await release(latches.pending[0]!.kind, "ok");
  assert.equal(await resuming, "refused");
  await signingOut;
  assert.equal((await records.load(STORED))?.owner, owner, "The refused resume left the record under its own owner.");
  await host.dispose();
});
