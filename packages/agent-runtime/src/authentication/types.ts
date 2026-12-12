// ------------------------------------------------------------------------------------------------
//                types.ts - Harness authentication state, interactions and input - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import type { AgentIsoDateTime } from "@agen-ai/agent-protocol";

import type { MaybePromise } from "../foundation.js";

// ------------------------------------------------------------------------------------------------
//                Instance Authentication State
// ------------------------------------------------------------------------------------------------

export const AGENT_AUTHENTICATION_STATE_STATUSES = [
  "authenticated",
  "unauthenticated",
  "unknown",
] as const;

export const AGENT_AUTHENTICATION_METHODS = [
  "api_key",
  "harness_login",
  "cloud_provider",
  "external_command",
] as const;

export type AgentAuthenticationStateStatus =
  (typeof AGENT_AUTHENTICATION_STATE_STATUSES)[number];
export type AgentAuthenticationMethod =
  (typeof AGENT_AUTHENTICATION_METHODS)[number];

/** Method and labels describe a signed-in harness only; the harness keeps every credential itself. */
export interface AgentAuthenticationState {
  readonly status: AgentAuthenticationStateStatus;
  readonly checkedAt: AgentIsoDateTime;
  readonly method?: AgentAuthenticationMethod;
  readonly accountLabel?: string;
  readonly planLabel?: string;
}

export interface AgentAuthenticationStateReadInput {
  readonly signal?: AbortSignal;
  /**
   * Called once when the provider's own read has settled, even after the read rejected for an abort or disposal. The
   * registry ignores the observer's own failures: a throw or a rejected promise never changes the read or escapes it.
   */
  readonly onProviderSettled?: () => void;
}

export interface AgentInstanceAuthenticationStatePort {
  readonly read: (
    input?: AgentAuthenticationStateReadInput,
  ) => MaybePromise<AgentAuthenticationState>;
}

// ------------------------------------------------------------------------------------------------
//                Login Interactions and Input
// ------------------------------------------------------------------------------------------------

export const AGENT_AUTHENTICATION_INTERACTION_KINDS = [
  "browser",
  "device_code",
  "terminal",
  "command",
] as const;

export const AGENT_AUTHENTICATION_TERMINAL_OUTPUT_MAX_LENGTH = 16_384;
export const AGENT_AUTHENTICATION_INPUT_MAX_LENGTH = 4_096;
export const AGENT_AUTHENTICATION_COMMAND_ARGUMENTS_MAX_LENGTH = 64;

export type AgentAuthenticationInteractionKind =
  (typeof AGENT_AUTHENTICATION_INTERACTION_KINDS)[number];

/**
 * What the user sees during the harness's own login: a URL the harness serves, a device code, a window
 * of the login program's output, or the harness's login command to run in the user's own terminal.
 */
export type AgentAuthenticationInteraction =
  | Readonly<{ kind: "browser"; url: string }>
  | Readonly<{ kind: "device_code"; verificationUrl: string; userCode: string }>
  | Readonly<{ kind: "terminal"; output: string; outputOffset: number; acceptsInput: boolean }>
  | Readonly<{ kind: "command"; command: string; args: readonly string[] }>;

export type AgentAuthenticationInput = Readonly<{ kind: "terminal"; data: string }>;
