// ------------------------------------------------------------------------------------------------
//                authenticationSignOut.ts - The harness's own sign-out and its one publication path - Dependencies: host
// ------------------------------------------------------------------------------------------------

import { failureOf, refused } from "./authenticationFailures.js";
import type { AuthenticationMachine } from "./authenticationMachine.js";
import { hostError } from "./errors.js";
import type { Fence } from "./ledger.js";
import type { NativeInstance } from "./native/index.js";
import type { SerialQueue } from "./serial.js";

export function createSignOut(input: Readonly<{ native: NativeInstance; machine: AuthenticationMachine; queue: SerialQueue }>) {
  const { native, machine, queue } = input;
  /**
   * The one way a sign-out the harness confirmed is published. The generation moves on first, so no read begun before the
   * confirmation can land its account; the sign-out command then reads the account, while a teardown that confirms one
   * never waits on a read and reports it `unknown`, as a failed read does.
   */
  const signedOut = async (refresh: boolean) => {
    const generation = machine.confirmSignOut();
    const account = refresh ? await native.readSignIn().catch(() => undefined) : undefined;
    machine.apply({ kind: "signed_out", generation, account });
  };
  let confirmation: { running: Promise<Fence | null> } | null = null;
  /**
   * A refusal or a throw after dispatch rejects sanitized; a sign-out the harness may still run keeps its fence, and
   * `accepted` returns it. A sign-out while that fence is live confirms it, and every confirmation source (the sign-out
   * command, a fence's retry, disposal) joins the one whose native call is in flight, so no second native sign-out is
   * dispatched beside it; once that call returned, the next source dispatches its own.
   */
  const signOutNatively = (refresh: boolean): Promise<Fence | null> => {
    if (confirmation !== null) return confirmation.running;
    const confirming = native.signingOut() !== null;
    const shared = { running: Promise.resolve<Fence | null>(null) };
    shared.running = (async (): Promise<Fence | null> => {
      const outcome = await native.signOut(() => queue.recover(() => confirmSignOut(), async () => undefined));
      if (confirmation === shared) confirmation = null;
      if (outcome.kind === "settled") {
        await signedOut(refresh);
        return null;
      }
      const failure = failureOf(outcome);
      if (failure !== undefined) throw refused("The harness could not sign out.", failure);
      return native.signingOut();
    })();
    if (confirming) confirmation = shared;
    return shared.running;
  };
  const confirmSignOut = async (): Promise<void> => {
    if (await signOutNatively(false) !== null) {
      throw hostError("agent_host_authentication_unsettled", "The harness has not confirmed the sign-out finished.");
    }
  };
  return { signOutNatively, confirmSignOut };
}
