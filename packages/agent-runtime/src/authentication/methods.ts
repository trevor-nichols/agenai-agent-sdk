// ------------------------------------------------------------------------------------------------
//                methods.ts - Harness login methods a provider lists for selection - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import { AGENT_AUTHENTICATION_FLOWS, type AgentAuthenticationFlow } from "@agen-ai/agent-protocol";

import { parseAgentCanonicalText, parseAgentProviderTechnicalId } from "../foundation.js";

/** One of the harness's own logins, for a harness that offers several per flow (one per integration, say). */
export interface AgentProviderAuthenticationMethod {
  /** Provider-defined, stable within an instance; passed back to `start` as `methodId`. */
  readonly methodId: string;
  /** The harness's own name for the method. */
  readonly label: string;
  /** How the user completes it. */
  readonly flow: AgentAuthenticationFlow;
  /** Explicit native default for callers that historically selected only this flow. At most one per flow. */
  readonly defaultForFlow?: true;
}

export interface AgentProviderAuthenticationListMethodsInput {
  readonly signal?: AbortSignal;
}

export const AGENT_AUTHENTICATION_METHODS_MAX_LENGTH = 256;
export const AGENT_AUTHENTICATION_METHOD_LABEL_MAX_LENGTH = 200;

/** Unique method ids, canonical labels, and only flows the provider's capabilities declare. */
export function parseAgentProviderAuthenticationMethods(
  value: unknown,
  declaredFlows: readonly AgentAuthenticationFlow[],
): readonly AgentProviderAuthenticationMethod[] {
  if (!Array.isArray(value) || value.length > AGENT_AUTHENTICATION_METHODS_MAX_LENGTH) {
    throw new TypeError(`Authentication methods must be an array of at most ${AGENT_AUTHENTICATION_METHODS_MAX_LENGTH} entries.`);
  }
  const seen = new Set<string>();
  const defaults = new Set<AgentAuthenticationFlow>();
  return Object.freeze(value.map((entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw new TypeError("Authentication method must be an object.");
    const method = entry as Record<string, unknown>;
    const methodId = parseAgentProviderTechnicalId(method.methodId, "Authentication methodId");
    if (seen.has(methodId)) throw new TypeError("Authentication method ids must be unique.");
    seen.add(methodId);
    const flow = method.flow as AgentAuthenticationFlow;
    if (!AGENT_AUTHENTICATION_FLOWS.includes(flow) || !declaredFlows.includes(flow)) {
      throw new TypeError("Authentication method flow is not declared by provider capabilities.");
    }
    const defaultForFlow = method.defaultForFlow;
    if (defaultForFlow !== undefined) {
      if (defaultForFlow !== true || defaults.has(flow)) throw new TypeError("Only one native default may be declared per flow.");
      defaults.add(flow);
    }
    return Object.freeze({
      methodId,
      ...(defaultForFlow === true ? { defaultForFlow } : {}),
      label: parseAgentCanonicalText(method.label, "Authentication method label", AGENT_AUTHENTICATION_METHOD_LABEL_MAX_LENGTH),
      flow,
    });
  }));
}
