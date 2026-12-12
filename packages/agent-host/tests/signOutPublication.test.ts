// ------------------------------------------------------------------------------------------------
//                signOutPublication.test.ts - A confirmed sign-out publishes once, and no older read outlives it
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentHostCleanupError } from "../src/index.js";
import { settle } from "./fixtures.js";
import { SIGNED_IN, gate, publishedStates, scriptedAccount, scriptedHost } from "./support/scriptedSignIn.js";

const accountOf = (state: Readonly<{ account: Readonly<{ status: string }>; message: string | null }>) => [state.account.status, state.message];

test("a sign-in read that overlaps a confirmed sign-out never publishes the account it read before it", async () => {
  const account = scriptedAccount();
  const { host } = await scriptedHost(account.change);
  assert.equal((await host.getAuthentication(SIGNED_IN)).account.status, "authenticated");
  const recorder = publishedStates(host);
  const signingOut = gate();
  const heldRead = gate();
  account.signOuts.push({ hold: signingOut });
  const signOut = host.signOut(SIGNED_IN);
  await settle();
  account.reads.push({ hold: heldRead });
  const reading = host.getAuthentication(SIGNED_IN);
  await settle();
  signingOut.open();
  assert.deepEqual(accountOf(await signOut), ["unauthenticated", "Signed out."]);
  heldRead.open();
  assert.deepEqual(accountOf(await reading), ["unauthenticated", "Signed out."], "the overlapping read returns the current state");
  await recorder.stop();
  const after = recorder.states.slice(recorder.states.findIndex((state) => state.message === "Signed out."));
  assert.deepEqual(after.map((state) => state.account.status), after.map(() => "unauthenticated"), "no state after the sign-out shows the old account");
  await host.dispose();
});

test("a confirmed sign-out whose refresh fails publishes an unknown account, not the previous one", async () => {
  const account = scriptedAccount();
  const { host } = await scriptedHost(account.change);
  assert.equal((await host.getAuthentication(SIGNED_IN)).account.status, "authenticated");
  account.reads.push({ fail: true });
  assert.deepEqual(accountOf(await host.signOut(SIGNED_IN)), ["unknown", "Signed out."]);
  await host.dispose();
});

test("a sign-out confirmed through its cleanup owner's retry publishes the signed-out state without waiting on a read", async () => {
  const account = scriptedAccount();
  const { host } = await scriptedHost(account.change);
  assert.equal((await host.getAuthentication(SIGNED_IN)).account.status, "authenticated");
  account.signOuts.push({ status: "accepted" });
  const cleanup = await host.signOut(SIGNED_IN).then(() => null, (error: unknown) => error);
  assert.ok(cleanup instanceof AgentHostCleanupError);
  const recorder = publishedStates(host);
  await settle();
  assert.equal(recorder.states.at(-1)?.message, "The harness is still signing out.");
  await cleanup.retryCleanup();
  await settle();
  await recorder.stop();
  assert.deepEqual(accountOf(recorder.states.at(-1)!), ["unknown", "Signed out."]);
  await host.dispose();
});

test("a read begun before a sign-out's confirmation and released during the sign-out's own refresh publishes nothing", async () => {
  const account = scriptedAccount();
  const { host } = await scriptedHost(account.change);
  assert.equal((await host.getAuthentication(SIGNED_IN)).account.status, "authenticated");
  const native = gate();
  const stale = gate();
  const refresh = gate();
  account.signOuts.push({ hold: native });
  const signOut = host.signOut(SIGNED_IN);
  await settle();
  account.reads.push({ hold: stale }, { hold: refresh });
  const reading = host.getAuthentication(SIGNED_IN);
  await settle();
  const recorder = publishedStates(host);
  native.open();
  await settle();
  stale.open();
  await reading;
  refresh.open();
  assert.deepEqual(accountOf(await signOut), ["unauthenticated", "Signed out."]);
  await recorder.stop();
  assert.deepEqual(recorder.states.map((state) => state.account.status), ["authenticated", "unauthenticated"]);
  await host.dispose();
});
