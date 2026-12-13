// ------------------------------------------------------------------------------------------------
//                accountGeneration.test.ts - No route that changes the account lets an older read publish past it
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentHostCleanupError, type AgentHost } from "../src/index.js";
import { settle } from "./fixtures.js";
import { SIGNED_IN, gate, publishedStates, scriptedAccount, scriptedHost, untilPhase } from "./support/scriptedSignIn.js";

type Account = ReturnType<typeof scriptedAccount>;

/** An accepted sign-out leaves its cleanup owner; the route under test then confirms it. */
async function acceptedSignOut(host: AgentHost, account: Account) {
  account.signOuts.push({ status: "accepted" });
  const cleanup = await host.signOut(SIGNED_IN).then(() => null, (error: unknown) => error);
  assert.ok(cleanup instanceof AgentHostCleanupError);
  return cleanup;
}

/**
 * Each route starts the native work that changes the account and returns its completion and the release of that work;
 * `stale` is the account an overlapping read sees before the change, and `message` the state the change publishes.
 */
const routes: Readonly<Record<string, Readonly<{
  signedIn: boolean;
  stale: string;
  message: string;
  start: (host: AgentHost, account: Account) => Promise<Readonly<{ done: Promise<unknown>; release: () => void }>>;
}>>> = {
  "the sign-out command": { signedIn: true, stale: "authenticated", message: "Signed out.", async start(host, account) {
    const native = gate();
    account.signOuts.push({ hold: native });
    return { done: host.signOut(SIGNED_IN), release: native.open };
  } },
  "a second sign-out confirming an accepted one": { signedIn: true, stale: "authenticated", message: "Signed out.", async start(host, account) {
    await acceptedSignOut(host, account);
    const native = gate();
    account.signOuts.push({ hold: native });
    return { done: host.signOut(SIGNED_IN), release: native.open };
  } },
  "a cleanup retry confirming an accepted sign-out": { signedIn: true, stale: "authenticated", message: "Signed out.", async start(host, account) {
    const cleanup = await acceptedSignOut(host, account);
    const native = gate();
    account.signOuts.push({ hold: native });
    return { done: cleanup.retryCleanup(), release: native.open };
  } },
  "a verified login": { signedIn: false, stale: "unauthenticated", message: "Sign-in complete.", async start(host) {
    const { flowId } = await host.startAuthentication(SIGNED_IN, { flow: "terminal" });
    await untilPhase(host, "waiting");
    let respond = () => {};
    const done = new Promise<unknown>((resolve) => {
      respond = () => resolve(host.respondToAuthentication(SIGNED_IN, { flowId: flowId!, input: { kind: "terminal", data: "code\n" } })
        .then(() => untilPhase(host, "succeeded")));
    });
    return { done, release: () => respond() };
  } },
};

test("a read entered before any account change and released after it never publishes the account it read", async (t) => {
  for (const [name, route] of Object.entries(routes)) {
    await t.test(name, async () => {
      const account = scriptedAccount(route.signedIn);
      const { host } = await scriptedHost(account.change);
      assert.equal((await host.getAuthentication(SIGNED_IN)).account.status, route.stale);
      const { done, release } = await route.start(host, account);
      await settle();
      const recorder = publishedStates(host);
      const heldRead = gate();
      account.reads.push({ hold: heldRead });
      const reading = host.getAuthentication(SIGNED_IN);
      await settle();
      release();
      await done;
      await settle();
      heldRead.open();
      const read = await reading;
      await settle();
      await recorder.stop();
      const changed = recorder.states.findIndex((state) => state.message === route.message);
      assert.ok(changed >= 0, "the change published its state");
      assert.notEqual(read.account.status, route.stale, "the older read returns the current state");
      assert.deepEqual(recorder.states.slice(changed).filter((state) => state.account.status === route.stale), []);
      await host.dispose();
    });
  }
});
