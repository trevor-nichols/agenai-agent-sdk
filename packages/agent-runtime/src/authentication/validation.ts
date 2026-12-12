// ------------------------------------------------------------------------------------------------
//                validation.ts - Authentication state, interaction and input validation - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import {
  parseAgentIsoDateTime,
  type AgentAuthenticationFlow,
} from "@agen-ai/agent-protocol";

import { parseAgentBoundedText, parseAgentCanonicalText } from "../foundation.js";
import { containsAgentControlCharacter } from "../internal/controlCharacters.js";
import {
  AGENT_AUTHENTICATION_COMMAND_ARGUMENTS_MAX_LENGTH,
  AGENT_AUTHENTICATION_INPUT_MAX_LENGTH,
  AGENT_AUTHENTICATION_METHODS,
  AGENT_AUTHENTICATION_STATE_STATUSES,
  AGENT_AUTHENTICATION_TERMINAL_OUTPUT_MAX_LENGTH,
  type AgentAuthenticationInput,
  type AgentAuthenticationInteraction,
  type AgentAuthenticationInteractionKind,
  type AgentAuthenticationMethod,
  type AgentAuthenticationState,
  type AgentAuthenticationStateStatus,
} from "./types.js";

// ------------------------------------------------------------------------------------------------
//                Shared Field Rules
// ------------------------------------------------------------------------------------------------

const VERIFICATION_URL_MAX_LENGTH = 2_048;
const VERIFICATION_URL_PATTERN = /^[Hh][Tt][Tt][Pp][Ss]:\/\/(?![^/?#]*@)/u;
const USER_CODE_MAX_LENGTH = 80;
const ACCOUNT_LABEL_MAX_LENGTH = 4_000;
const PLAN_LABEL_MAX_LENGTH = 200;
const COMMAND_TEXT_MAX_LENGTH = 4_096;

const INTERACTION_KINDS_BY_FLOW: Readonly<Record<AgentAuthenticationFlow, readonly AgentAuthenticationInteractionKind[]>> = {
  browser: ["browser"],
  device_code: ["device_code"],
  terminal: ["terminal", "command"],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseAgentAuthenticationUrl(value: unknown, field: string): string {
  if (
    typeof value !== "string"
    || value.length > VERIFICATION_URL_MAX_LENGTH
    || !VERIFICATION_URL_PATTERN.test(value)
  ) {
    throw new TypeError(
      `Authentication ${field} must use HTTPS without user information and contain at most 2,048 characters.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError(`Authentication ${field} must be a valid URL.`);
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    throw new TypeError(`Authentication ${field} must use HTTPS without user information.`);
  }
  return value;
}

export function parseAgentAuthenticationUserCode(value: unknown): string {
  return parseAgentCanonicalText(value, "Authentication userCode", USER_CODE_MAX_LENGTH);
}

export function parseAgentAuthenticationAccountLabel(value: unknown): string {
  return parseAgentCanonicalText(value, "Authentication accountLabel", ACCOUNT_LABEL_MAX_LENGTH);
}

function parseCommandText(value: unknown, field: string): string {
  const text = parseAgentBoundedText(value, field, COMMAND_TEXT_MAX_LENGTH);
  if (containsAgentControlCharacter(text)) {
    throw new TypeError(`${field} must not contain control characters.`);
  }
  return text;
}

// ------------------------------------------------------------------------------------------------
//                Interactions
// ------------------------------------------------------------------------------------------------

export function parseAgentAuthenticationInteraction(value: unknown): AgentAuthenticationInteraction {
  if (!isRecord(value)) throw new TypeError("Authentication interaction must be an object.");
  switch (value.kind) {
    case "browser":
      return Object.freeze({ kind: "browser", url: parseAgentAuthenticationUrl(value.url, "url") });
    case "device_code":
      return Object.freeze({
        kind: "device_code",
        verificationUrl: parseAgentAuthenticationUrl(value.verificationUrl, "verificationUrl"),
        userCode: parseAgentAuthenticationUserCode(value.userCode),
      });
    case "terminal": {
      if (
        typeof value.output !== "string"
        || value.output.length > AGENT_AUTHENTICATION_TERMINAL_OUTPUT_MAX_LENGTH
      ) {
        throw new TypeError("Authentication terminal output must be a string of at most 16,384 characters.");
      }
      if (!Number.isSafeInteger(value.outputOffset) || (value.outputOffset as number) < 0) {
        throw new TypeError("Authentication terminal outputOffset must be a non-negative safe integer.");
      }
      if (typeof value.acceptsInput !== "boolean") {
        throw new TypeError("Authentication terminal acceptsInput must be a boolean.");
      }
      return Object.freeze({
        kind: "terminal",
        output: value.output,
        outputOffset: value.outputOffset as number,
        acceptsInput: value.acceptsInput,
      });
    }
    case "command": {
      const command = parseCommandText(value.command, "Authentication command");
      if (!command.startsWith("/")) {
        throw new TypeError("Authentication command must be an absolute path.");
      }
      if (!Array.isArray(value.args) || value.args.length > AGENT_AUTHENTICATION_COMMAND_ARGUMENTS_MAX_LENGTH) {
        throw new TypeError("Authentication command args must be an array of at most 64 strings.");
      }
      const args = value.args.map((argument: unknown) => {
        if (typeof argument !== "string" || argument.length > COMMAND_TEXT_MAX_LENGTH || containsAgentControlCharacter(argument)) {
          throw new TypeError("Authentication command arguments must be bounded strings without control characters.");
        }
        return argument;
      });
      return Object.freeze({ kind: "command", command, args: Object.freeze(args) });
    }
    default:
      throw new TypeError("Authentication interaction kind is unsupported.");
  }
}

export function isAgentAuthenticationInteractionForFlow(
  flow: AgentAuthenticationFlow,
  interaction: AgentAuthenticationInteraction,
): boolean {
  return INTERACTION_KINDS_BY_FLOW[flow].includes(interaction.kind);
}

/** The progress interaction, or the one implied by a flow whose provider reports only a URL and code. */
export function resolveAgentAuthenticationInteraction(
  flow: AgentAuthenticationFlow,
  progress: Readonly<{ interaction?: AgentAuthenticationInteraction; verificationUrl?: string; userCode?: string }>,
): AgentAuthenticationInteraction | undefined {
  if (progress.interaction !== undefined) return progress.interaction;
  if (flow === "device_code" && progress.verificationUrl !== undefined && progress.userCode !== undefined) {
    return Object.freeze({ kind: "device_code", verificationUrl: progress.verificationUrl, userCode: progress.userCode });
  }
  if (flow === "browser" && progress.verificationUrl !== undefined) {
    return Object.freeze({ kind: "browser", url: progress.verificationUrl });
  }
  return undefined;
}

// ------------------------------------------------------------------------------------------------
//                State and Input
// ------------------------------------------------------------------------------------------------

export interface CreateAgentAuthenticationStateInput {
  readonly status: AgentAuthenticationStateStatus;
  readonly checkedAt: string;
  readonly method?: AgentAuthenticationMethod;
  readonly accountLabel?: string;
  readonly planLabel?: string;
}

export function createAgentAuthenticationState(
  input: CreateAgentAuthenticationStateInput,
): AgentAuthenticationState {
  if (!isRecord(input) || !AGENT_AUTHENTICATION_STATE_STATUSES.includes(input.status)) {
    throw new TypeError("Authentication state status is unsupported.");
  }
  const signedIn = input.status === "authenticated";
  if (signedIn !== (input.method !== undefined)) {
    throw new TypeError("An authenticated state names its method, and only an authenticated state does.");
  }
  if (!signedIn && (input.accountLabel !== undefined || input.planLabel !== undefined)) {
    throw new TypeError("Only an authenticated state carries account or plan labels.");
  }
  if (input.method !== undefined && !AGENT_AUTHENTICATION_METHODS.includes(input.method)) {
    throw new TypeError("Authentication method is unsupported.");
  }
  return Object.freeze({
    status: input.status,
    checkedAt: parseAgentIsoDateTime(input.checkedAt),
    ...(input.method === undefined ? {} : { method: input.method }),
    ...(input.accountLabel === undefined
      ? {}
      : { accountLabel: parseAgentAuthenticationAccountLabel(input.accountLabel) }),
    ...(input.planLabel === undefined
      ? {}
      : { planLabel: parseAgentCanonicalText(input.planLabel, "Authentication planLabel", PLAN_LABEL_MAX_LENGTH) }),
  });
}

export function parseAgentAuthenticationInput(value: unknown): AgentAuthenticationInput {
  if (
    !isRecord(value)
    || value.kind !== "terminal"
    || typeof value.data !== "string"
    || value.data.length > AGENT_AUTHENTICATION_INPUT_MAX_LENGTH
  ) {
    throw new TypeError("Authentication input must be terminal data of at most 4,096 characters.");
  }
  return Object.freeze({ kind: "terminal", data: value.data });
}
