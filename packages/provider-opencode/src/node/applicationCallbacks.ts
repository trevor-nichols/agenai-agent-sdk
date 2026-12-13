// ------------------------------------------------------------------------------------------------
//                applicationCallbacks.ts - An application callback's failure is the application's, never OpenCode's (item 7, review 44 C)
// ------------------------------------------------------------------------------------------------

import { isAgentRuntimeDeliveryRefusal } from '@agen-ai/agent-runtime';

export const OPENCODE_APPLICATION_CALLBACK_FAILED = 'opencode_application_callback_failed';

/** Whether `value` is a promise an application callback returned, which is observed so its rejection is never unhandled. */
export const openCodeThenable = (value: unknown): value is PromiseLike<unknown> =>
  value !== null && (typeof value === 'object' || typeof value === 'function') && typeof (value as PromiseLike<unknown>).then === 'function';

/** Invoke a callback once, preserving its synchronous value and observing any asynchronous rejection. */
export function invokeOpenCodeApplication<Value>(call: () => Value, failure: (error: unknown) => void):
  Readonly<{ kind: 'value'; value: Value } | { kind: 'pending'; settled: Promise<void> } | { kind: 'failed' }> {
  try {
    const returned = call();
    if (openCodeThenable(returned)) return { kind: 'pending', settled: Promise.resolve(returned).then(() => undefined, failure) };
    return { kind: 'value', value: returned };
  } catch (error) {
    failure(error);
    return { kind: 'failed' };
  }
}

/** A synchronous value hook can refuse immediately. A returned thenable is observed and has no synchronous value. */
export function openCodeApplicationValue<Value>(call: () => Value, refuse?: (error: unknown) => never): Value | undefined {
  let rejected: { error: unknown } | undefined;
  const result = invokeOpenCodeApplication(call, (error) => { rejected = { error }; });
  if (result.kind === 'value') return result.value;
  if (rejected && refuse) return refuse(rejected.error);
  return undefined;
}

/**
 * Calls an application observer. A throw or rejection uses the same content-free diagnostic and the observer's
 * optional failure handling. A diagnostic sink uses this without a reporter to avoid recursive reports. Through the
 * registry the observer is the runtime's: a delivery it refused never reached the application, so it is no failure of the application's.
 */
export function observeOpenCodeApplication(call: (() => unknown) | undefined, warn?: (reasonCode: string) => void, onFailure?: (error: unknown) => void): void | Promise<void> {
  if (!call) return;
  const failed = (error: unknown) => {
    onFailure?.(error);
    if (!isAgentRuntimeDeliveryRefusal(error)) warn?.(OPENCODE_APPLICATION_CALLBACK_FAILED);
  };
  const result = invokeOpenCodeApplication(call, failed);
  if (result.kind === 'pending') return result.settled;
}
