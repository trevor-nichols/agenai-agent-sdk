// ------------------------------------------------------------------------------------------------
//                nativeMembers.ts - What each member of the native instance and its turn is
// ------------------------------------------------------------------------------------------------

/**
 * Every effect the native module dispatches returns an `Outcome` and nothing else, a dispatch returns an `Outcome` or a
 * dispatch receipt, a read returns a value, and a signal only aborts.
 */
export const SURFACE: Readonly<Record<string, "effect" | "dispatch" | "read" | "state" | "signal">> = {
  closeSession: "effect", endTurn: "effect", steer: "dispatch", cancelLogin: "effect", respondLogin: "effect", signOut: "effect",
  readCatalog: "read", readSignIn: "read", listLoginMethods: "read", openSession: "read", beginTurn: "read", beginLogin: "read",
  instanceId: "state", capabilities: "state", ledger: "state", publishesCatalog: "state", resumes: "state", branches: "state",
  installed: "state", isOpen: "state", fenced: "state", failedClose: "state", ending: "state", signIn: "state", signingOut: "state", loginFence: "state",
  loginFences: "state", abortLogins: "signal", abortLogin: "signal",
};

/** A native turn's members: reading its outputs, stopping it, and resolving one of its requests. */
export const TURN_SURFACE: Readonly<Record<string, "effect" | "read">> = { next: "read", stop: "effect", resolve: "effect" };
