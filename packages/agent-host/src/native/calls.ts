// ------------------------------------------------------------------------------------------------
//                calls.ts - Native calls owned by the ledger from the tick they are made - Dependencies: ledger
// ------------------------------------------------------------------------------------------------

import type { Admission, InstanceLedger, NativeEntry, NativeKind } from "../ledger.js";

/** One provider call under a fresh entry; `work` admitted during disposal reaches the harness before its abort. */
export function startNative<Value>(ledger: InstanceLedger, kind: NativeKind, admission: Admission,
  invoke: (signal: AbortSignal) => Value | PromiseLike<Value>, caller?: AbortSignal, subject?: string)
  : Readonly<{ entry: NativeEntry; result: Promise<Value> }> {
  const entry = ledger.start(kind, admission, caller, subject);
  let result: Promise<Value>;
  try { result = Promise.resolve(invoke(entry.signal)); } catch (error) { result = Promise.reject(error); }
  entry.started();
  return { entry, result };
}

/** A provider call whose entry ends when the provider's own promise settles. */
export function callNative<Value>(ledger: InstanceLedger, kind: NativeKind, admission: Admission,
  invoke: (signal: AbortSignal) => Value | PromiseLike<Value>, caller?: AbortSignal, subject?: string): Promise<Value> {
  const { entry, result } = startNative(ledger, kind, admission, invoke, caller, subject);
  void result.then(entry.done, entry.done);
  return result;
}
