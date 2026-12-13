// ------------------------------------------------------------------------------------------------
//                contracts.ts - What the native module hands the rest of the host - Dependencies: runtime types
// ------------------------------------------------------------------------------------------------

import type { AgentRequestResolution } from "@agen-ai/agent-protocol";
import type { AgentProviderOutput } from "@agen-ai/agent-runtime";

import type { AgentHostError } from "../errors.js";
import { providerFailure } from "../failures.js";
import type { Outcome } from "../outcome.js";
import { isInstance, readString } from "../inspection.js";

/** A live native session; only the native module reaches the provider's session behind it. */
export interface NativeSession {
  readonly sessionId: string;
  readonly interrupts: boolean;
  readonly steers: boolean;
}

/** Why the harness refused a resolution: the request is still `pending`, it is `unavailable`, or it was not this turn's (`mismatch`). */
export type ResolutionRefusal = "pending" | "unavailable" | "mismatch";

/** How a turn the host ended natively stopped: the harness confirmed the interruption, the turn ended after one, or its session closed. */
export type TurnEnding = "interrupted" | "ended" | "closed";

/** The harness can confirm dispatch before it confirms consumption on the turn's reader. */
export type SteeringReceipt = Outcome | Readonly<{ kind: "dispatched" }>;

/** The public errors and the retry for native work whose end the harness has not confirmed. */
export type Recovery = Readonly<{ errors: readonly unknown[]; retry: () => Promise<void> }>;

export interface NativeTurn {
  /** The next output; a provider failure arrives as a host error. */
  readonly next: () => Promise<IteratorResult<AgentProviderOutput>>;
  /** Ends a reader that stopped before its iterator finished; an unsettled outcome carries the session fence's owner. */
  readonly stop: () => Promise<Outcome>;
  /** The dispatch's signal aborts on `abort`; its entry ends when the provider's receipt settles. */
  readonly resolve: (resolution: AgentRequestResolution) => Readonly<{
    outcome: Promise<Outcome<undefined, ResolutionRefusal>>;
    abort: (reason: unknown) => void;
  }>;
}

export interface LoginReader {
  readonly onOutput: (output: AgentProviderOutput) => Promise<void>;
  readonly stopped: () => boolean;
  /** The recovery for an attempt whose iterator failed while the harness's login may be live; the failure is already a host error. */
  readonly lost: (error: AgentHostError) => Recovery;
}

/** The provider ended on the host's own abort: it threw the signal's reason or an `AbortError` after the signal aborted. */
export const isOwnAbort = (signal: AbortSignal, error: unknown) => signal.aborted
  && (error === signal.reason || (isInstance(error, Error) && readString(error, "name") === "AbortError"));

/** The caller's own abort rejects with its reason; any other failure is a host error without the harness's text. */
export async function forCaller<Value>(caller: AbortSignal | undefined, message: string, read: Promise<Value>): Promise<Value> {
  try {
    return await read;
  } catch (error) {
    if (caller?.aborted) throw caller.reason;
    throw providerFailure(error, message);
  }
}

/** Rejects with the caller's reason once it aborts, even in the tick the native call was entered; the ledger keeps the call itself. */
export function untilAborted<Value>(work: Promise<Value>, caller: AbortSignal | undefined): Promise<Value> {
  if (caller === undefined) return work;
  return new Promise<Value>((resolve, reject) => {
    const onAbort = () => reject(caller.reason);
    caller.addEventListener("abort", onAbort, { once: true });
    if (caller.aborted) onAbort();
    void work.then(resolve, reject).finally(() => caller.removeEventListener("abort", onAbort));
  });
}
