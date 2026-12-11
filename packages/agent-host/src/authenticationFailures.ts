// ------------------------------------------------------------------------------------------------
//                authenticationFailures.ts - The login actor's host-written refusals and failed states - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import type { AgentError } from "@agen-ai/agent-protocol";

import { hostError } from "./errors.js";
import { publicFailure } from "./failures.js";
import type { Outcome } from "./outcome.js";

export type Failure = Readonly<{ error: unknown }>;

export const LOGIN_INCOMPLETE: AgentError = Object.freeze({
  category: "authentication", code: "agent_host_authentication_incomplete",
  message: "The harness login ended without a result.", recovery: Object.freeze({ kind: "retry" }),
});
/** Typed input whose receipt came after the attempt's ending started: the ending decides the attempt, and the input is not taken. */
export const INPUT_OVERTAKEN: AgentError = Object.freeze({
  category: "authentication", code: "agent_host_authentication_ended",
  message: "The sign-in ended before the harness confirmed the input.", recovery: Object.freeze({ kind: "retry" }),
});
export const CLEANUP_FAILED = "The harness could not finish cleaning up the sign-in.";
export const loginUnsettled = () => hostError("agent_host_authentication_unsettled", "The harness has not confirmed the sign-in ended.");
export const refused = (message: string, failure?: Failure) => hostError("agent_host_authentication_failed", message,
  failure === undefined ? {} : { failure: publicFailure(failure.error, message) });
export const failedPatch = (message: string, failure: Failure) => ({ phase: "failed" as const, interaction: null, expiresAt: null,
  message, error: publicFailure(failure.error, message) });
/** The failure an effect that did not settle reports: a refusal's, or a throw's after dispatch; `accepted` carries none. */
export const failureOf = (outcome: Outcome<unknown, unknown>): Failure | undefined =>
  outcome.kind === "refused" || (outcome.kind === "uncertain" && outcome.error !== undefined) ? { error: outcome.error } : undefined;
