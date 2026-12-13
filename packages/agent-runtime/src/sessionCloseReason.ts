// ------------------------------------------------------------------------------------------------
//                sessionCloseReason.ts - The abort reason a session's stop gives its signals, known by identity - Dependencies: none
// ------------------------------------------------------------------------------------------------

/** Each close reason, the session lifetime whose stop issued it, and its message. */
const issued = new WeakMap<object, Readonly<{ issuer: object; message: string }>>();

/**
 * A new `AbortError` with `message`, recorded as a reason the runtime aborts a session's signals with when it stops the
 * session `issuer` stands for, its lifetime signal.
 */
export function createAgentRuntimeSessionCloseReason(message: string, issuer: object): DOMException {
  const reason = new DOMException(message, "AbortError");
  issued.set(reason, { issuer, message });
  return reason;
}

/**
 * Whether `reason` is the abort reason the runtime gave a validated session's signals because it stopped the session to
 * close it, explicitly or automatically: the session lifetime behind each operation's `signal` and each environment read
 * and watch, and the stop of a running turn's `signal`. Only that exact object, a `DOMException` named `AbortError`: a caller's
 * own abort reason, a copy, a wrapper and an error carrying it as its cause are not. Another session's provider never
 * receives it as one: an application that reuses it to abort a call there gives that provider an ordinary `AbortError`.
 */
export function isAgentRuntimeSessionCloseReason(reason: unknown): boolean {
  return reason !== null && typeof reason === "object" && issued.has(reason);
}

/**
 * A caller's own abort reason as the session `issuer` stands for gives it to its provider: the reason itself, unless
 * another session's stop issued it, as an application can reuse an object the runtime rejected one of its calls with.
 * Then it is an unmarked `AbortError` with the same message, which this session's provider takes for the caller's abort.
 */
export function callerAbortReason<Reason>(reason: Reason, issuer: object): Reason | DOMException {
  if (reason === null || typeof reason !== "object") return reason;
  const record = issued.get(reason);
  return record === undefined || record.issuer === issuer ? reason : new DOMException(record.message, "AbortError");
}

/**
 * The signal a session gives its provider for a call: it aborts with the first of `runtime`, then `caller`, to abort,
 * taking `caller`'s reason through `callerAbortReason`. It aborts at the point a signal depending on its sources would,
 * once the aborting source's own listeners ran, and lives no longer than they can abort.
 */
export function callerSignalBeside(caller: AbortSignal, runtime: readonly AbortSignal[], issuer: object): AbortSignal {
  const trigger = AbortSignal.any([...runtime, caller]);
  const reasonOf = () => caller.aborted && trigger.reason === caller.reason ? callerAbortReason(caller.reason, issuer) : trigger.reason;
  if (trigger.aborted) return AbortSignal.abort(reasonOf());
  const forwarded = new AbortController();
  trigger.addEventListener("abort", () => { forwarded.abort(reasonOf()); }, { once: true });
  return forwarded.signal;
}
