// ------------------------------------------------------------------------------------------------
//                limits.ts - Live session capacity and idle timers - Dependencies: host errors
// ------------------------------------------------------------------------------------------------

import { hostError } from "./errors.js";
import type { AgentHostLimits } from "./types.js";

export interface AgentHostCapacity {
  /** Reserves one live provider session; the returned release is idempotent. */
  readonly reserve: (instanceId: string) => () => void;
}

function positiveLimit(value: number | undefined, field: string): number {
  if (value === undefined) return Number.POSITIVE_INFINITY;
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`Agent host ${field} must be a positive integer.`);
  return value;
}

export function validateAgentHostLimits(limits: AgentHostLimits = {}): AgentHostLimits {
  positiveLimit(limits.maxLiveSessions, "maxLiveSessions");
  positiveLimit(limits.maxLiveSessionsPerInstance, "maxLiveSessionsPerInstance");
  positiveLimit(limits.idleTtlMs, "idleTtlMs");
  positiveLimit(limits.requestTimeoutMs, "requestTimeoutMs");
  positiveLimit(limits.interruptTimeoutMs, "interruptTimeoutMs");
  positiveLimit(limits.authenticationTimeoutMs, "authenticationTimeoutMs");
  return Object.freeze({ ...limits });
}

export function createAgentHostCapacity(limits: AgentHostLimits): AgentHostCapacity {
  const maxLive = positiveLimit(limits.maxLiveSessions, "maxLiveSessions");
  const maxPerInstance = positiveLimit(limits.maxLiveSessionsPerInstance, "maxLiveSessionsPerInstance");
  const perInstance = new Map<string, number>();
  let live = 0;
  return Object.freeze({
    reserve(instanceId: string) {
      const used = perInstance.get(instanceId) ?? 0;
      if (live >= maxLive || used >= maxPerInstance) {
        throw hostError("agent_host_capacity_exceeded",
          `The host already runs its maximum live sessions${used >= maxPerInstance ? ` for instance ${instanceId}` : ""}.`);
      }
      live += 1;
      perInstance.set(instanceId, used + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        live -= 1;
        perInstance.set(instanceId, (perInstance.get(instanceId) ?? 1) - 1);
      };
    },
  });
}

/** A timer that bounds work the application awaits keeps the process alive; an idle timer does not. */
export function startHostTimer(milliseconds: number, onFire: () => void, options: Readonly<{ idle?: boolean }> = {}): () => void {
  const timer = setTimeout(onFire, milliseconds) as unknown as { unref?: () => void };
  if (options.idle === true) timer.unref?.();
  return () => clearTimeout(timer as unknown as ReturnType<typeof setTimeout>);
}
