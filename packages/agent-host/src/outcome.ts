// ------------------------------------------------------------------------------------------------
//                outcome.ts - The three ways an effect the host dispatches can end - Dependencies: none
// ------------------------------------------------------------------------------------------------

/**
 * `settled`: the effect happened. `refused`: a typed refusal before any effect (a `failed` receipt, a compare-and-set
 * conflict, or a rejection before the runtime handed the call to the provider, which its dispatch observer proves),
 * with the `reason` the receipt gave. `uncertain`: the effect may have happened (a throw or abort after
 * dispatch, `accepted`, `waiting_for_request`, a lost acknowledgement). A throw is never `refused`: an uncertain native
 * effect keeps a fence and a teardown retry, and an uncertain store write keeps its candidate owner until a read-back
 * reconciles it. The native module returns nothing else for an effect it dispatched.
 */
export type Outcome<Value = undefined, Reason = undefined> =
  | Readonly<{ kind: "settled"; value: Value }>
  | Readonly<{ kind: "refused"; error: unknown; reason: Reason }>
  | Readonly<{ kind: "uncertain"; error?: unknown }>;

export const settled = <Value = undefined>(value?: Value): Outcome<Value, never> => Object.freeze({ kind: "settled", value: value as Value });
export const refused = <Reason = undefined>(error: unknown, reason?: Reason): Outcome<never, Reason> =>
  Object.freeze({ kind: "refused", error, reason: reason as Reason });
export const uncertain = (error?: unknown): Outcome<never, never> =>
  Object.freeze(error === undefined ? { kind: "uncertain" } : { kind: "uncertain", error });
