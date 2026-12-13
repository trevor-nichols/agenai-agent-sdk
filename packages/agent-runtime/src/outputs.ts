// ------------------------------------------------------------------------------------------------
//                outputs.ts - Neutral semantic and technical output union - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import {
  parseAgentError,
  parseAgentEvent,
  parseAgentIsoDateTime,
  parseAgentProviderRefs,
  type AgentError,
  type AgentEvent,
  type AgentIsoDateTime,
  type AgentProviderRefs,
} from "@agen-ai/agent-protocol";

import {
  createAgentArtifactCandidate,
  type AgentArtifactCandidate,
  type CreateAgentArtifactCandidateInput,
} from "./artifacts.js";
import {
  createAgentProviderEvidence,
  validateAgentProviderRequestContext,
  validateAgentProviderEvidence,
  type AgentProviderEvidence,
  type AgentProviderRequestContext,
  type CreateAgentProviderEvidenceInput,
} from "./evidence.js";
import type { AgentAuthenticationInteraction } from "./authentication/types.js";
import {
  parseAgentAuthenticationAccountLabel,
  parseAgentAuthenticationInteraction,
  parseAgentAuthenticationUrl,
  parseAgentAuthenticationUserCode,
} from "./authentication/validation.js";
import {
  parseAgentBoundedText,
  parseAgentProviderTechnicalId,
} from "./foundation.js";

// ------------------------------------------------------------------------------------------------
//                Technical Output Contracts
// ------------------------------------------------------------------------------------------------

export const AGENT_PROCESS_LIFECYCLE_TYPES = [
  "process.started",
  "process.ready",
  "process.exited",
  "process.timeout",
  "process.interrupted",
  "process.error",
] as const;

export type AgentProcessLifecycleType =
  (typeof AGENT_PROCESS_LIFECYCLE_TYPES)[number];

export interface AgentProcessLifecycle {
  readonly type: AgentProcessLifecycleType;
  readonly occurredAt: AgentIsoDateTime;
  readonly message?: string;
  readonly exitCode?: number;
  readonly error?: AgentError;
}

export const AGENT_AUTHENTICATION_STATUSES = [
  "awaiting_user",
  "completed",
  "failed",
  "canceled",
  "expired",
] as const;

export type AgentAuthenticationStatus =
  (typeof AGENT_AUTHENTICATION_STATUSES)[number];

export interface AgentAuthenticationProgress {
  readonly attemptId: string;
  readonly status: AgentAuthenticationStatus;
  readonly occurredAt: AgentIsoDateTime;
  readonly providerLoginId?: string;
  readonly verificationUrl?: string;
  readonly userCode?: string;
  readonly expiresAt?: AgentIsoDateTime;
  readonly accountLabel?: string;
  readonly error?: AgentError;
  readonly interaction?: AgentAuthenticationInteraction;
}

export interface AgentProviderEventOutput {
  readonly kind: "event";
  readonly event: AgentEvent;
  readonly evidence?: AgentProviderObservationEvidence;
  readonly requestContext?: AgentProviderRequestContext;
}

export interface AgentProviderLifecycleOutput {
  readonly kind: "lifecycle";
  readonly lifecycle: AgentProcessLifecycle;
}

export interface AgentProviderAuthenticationOutput {
  readonly kind: "authentication";
  readonly progress: AgentAuthenticationProgress;
}

export interface AgentProviderArtifactOutput {
  readonly kind: "artifact";
  readonly candidate: AgentArtifactCandidate;
  readonly providerRefs?: AgentProviderRefs;
}

export interface AgentProviderEvidenceOutput {
  readonly kind: "evidence";
  readonly evidence: AgentProviderDiagnosticEvidence;
}

export type AgentProviderObservationEvidence = AgentProviderEvidence &
  Readonly<{ category: "provider_event" | "provider_request" }>;

export type AgentProviderDiagnosticEvidence = AgentProviderEvidence &
  Readonly<{ category: "diagnostic" }>;

export type AgentProviderOutput =
  | AgentProviderEventOutput
  | AgentProviderLifecycleOutput
  | AgentProviderAuthenticationOutput
  | AgentProviderArtifactOutput
  | AgentProviderEvidenceOutput;

// ------------------------------------------------------------------------------------------------
//                Output Construction
// ------------------------------------------------------------------------------------------------

/** An interaction is shown only while the harness awaits the user, and repeats the progress URL and code. */
function authenticationInteraction(input: {
  readonly status: AgentAuthenticationStatus;
  readonly verificationUrl?: string;
  readonly userCode?: string;
  readonly interaction: unknown;
}): AgentAuthenticationInteraction {
  if (input.status !== "awaiting_user") {
    throw new TypeError("Only awaiting_user authentication progress may carry an interaction.");
  }
  const interaction = parseAgentAuthenticationInteraction(input.interaction);
  if (
    (interaction.kind === "device_code"
      && (interaction.verificationUrl !== input.verificationUrl || interaction.userCode !== input.userCode))
    || (interaction.kind === "browser"
      && input.verificationUrl !== undefined && interaction.url !== input.verificationUrl)
  ) {
    throw new TypeError("Authentication interaction must repeat the progress verificationUrl and userCode.");
  }
  return interaction;
}

function boundedText(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return parseAgentBoundedText(value, field, 4_000);
}

function validatedObservationEvidence(
  input: AgentProviderEvidence,
): AgentProviderObservationEvidence {
  const evidence = validateAgentProviderEvidence(input);
  if (evidence.category === "diagnostic") {
    throw new TypeError(
      "Agent event evidence must describe a provider event or request.",
    );
  }
  return evidence as AgentProviderObservationEvidence;
}

function validatedDiagnosticEvidence(
  input: AgentProviderEvidence,
): AgentProviderDiagnosticEvidence {
  const evidence = validateAgentProviderEvidence(input);
  if (evidence.category !== "diagnostic") {
    throw new TypeError(
      "Standalone agent evidence must be diagnostic.",
    );
  }
  return evidence as AgentProviderDiagnosticEvidence;
}

export interface CreateAgentEventOutputOptions {
  readonly evidence?: AgentProviderObservationEvidence;
  readonly requestContext?: AgentProviderRequestContext;
}

export function createAgentEventOutput(
  input: unknown,
  options: CreateAgentEventOutputOptions = {},
): AgentProviderEventOutput {
  const event = parseAgentEvent(input);
  if (options.requestContext !== undefined && event.type !== "request.opened") {
    throw new TypeError(
      "Provider request context may be attached only to request.opened events.",
    );
  }
  if (
    options.evidence !== undefined &&
    (options.evidence.category === "provider_request") !==
      (event.type === "request.opened")
  ) {
    throw new TypeError(
      "Provider request evidence must be attached exactly to request.opened events.",
    );
  }
  return Object.freeze({
    kind: "event" as const,
    event,
    ...(options.evidence === undefined
      ? {}
      : { evidence: validatedObservationEvidence(options.evidence) }),
    ...(options.requestContext === undefined
      ? {}
      : {
          requestContext: validateAgentProviderRequestContext(
            options.requestContext,
          ),
        }),
  });
}

export function createAgentLifecycleOutput(input: {
  readonly type: AgentProcessLifecycleType;
  readonly occurredAt: string;
  readonly message?: string;
  readonly exitCode?: number;
  readonly error?: AgentError;
}): AgentProviderLifecycleOutput {
  if (!AGENT_PROCESS_LIFECYCLE_TYPES.includes(input.type)) {
    throw new TypeError("Agent process lifecycle type is unsupported.");
  }
  if (
    input.exitCode !== undefined &&
    (!Number.isSafeInteger(input.exitCode) || input.exitCode < -1)
  ) {
    throw new TypeError(
      "Agent process exitCode must be a safe integer of at least -1.",
    );
  }
  return Object.freeze({
    kind: "lifecycle" as const,
    lifecycle: Object.freeze({
      type: input.type,
      occurredAt: parseAgentIsoDateTime(input.occurredAt),
      ...(input.message === undefined
        ? {}
        : { message: boundedText(input.message, "lifecycle message") }),
      ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
      ...(input.error === undefined
        ? {}
        : { error: parseAgentError(input.error) }),
    }),
  });
}

export function createAgentAuthenticationOutput(input: {
  readonly attemptId: string;
  readonly status: AgentAuthenticationStatus;
  readonly occurredAt: string;
  readonly providerLoginId?: string;
  readonly verificationUrl?: string;
  readonly userCode?: string;
  readonly expiresAt?: string;
  readonly accountLabel?: string;
  readonly error?: AgentError;
  readonly interaction?: AgentAuthenticationInteraction;
}): AgentProviderAuthenticationOutput {
  if (!AGENT_AUTHENTICATION_STATUSES.includes(input.status)) {
    throw new TypeError("Agent authentication status is unsupported.");
  }
  if ((input.status === "failed") !== (input.error !== undefined)) {
    throw new TypeError(
      "Only failed agent authentication progress must include an error.",
    );
  }
  return Object.freeze({
    kind: "authentication" as const,
    progress: Object.freeze({
      attemptId: parseAgentProviderTechnicalId(input.attemptId, "attemptId"),
      status: input.status,
      occurredAt: parseAgentIsoDateTime(input.occurredAt),
      ...(input.providerLoginId === undefined
        ? {}
        : {
            providerLoginId: parseAgentProviderTechnicalId(
              input.providerLoginId,
              "providerLoginId",
            ),
          }),
      ...(input.verificationUrl === undefined
        ? {}
        : {
            verificationUrl: parseAgentAuthenticationUrl(
              input.verificationUrl,
              "verificationUrl",
            ),
          }),
      ...(input.userCode === undefined
        ? {}
        : { userCode: parseAgentAuthenticationUserCode(input.userCode) }),
      ...(input.expiresAt === undefined
        ? {}
        : { expiresAt: parseAgentIsoDateTime(input.expiresAt) }),
      ...(input.accountLabel === undefined
        ? {}
        : { accountLabel: parseAgentAuthenticationAccountLabel(input.accountLabel) }),
      ...(input.error === undefined
        ? {}
        : { error: parseAgentError(input.error) }),
      ...(input.interaction === undefined
        ? {}
        : { interaction: authenticationInteraction({ ...input, interaction: input.interaction }) }),
    }),
  });
}

export function createAgentArtifactOutput(
  input: CreateAgentArtifactCandidateInput,
  options?: { readonly providerRefs?: AgentProviderRefs },
): AgentProviderArtifactOutput {
  return Object.freeze({
    kind: "artifact" as const,
    candidate: createAgentArtifactCandidate(input),
    ...(options?.providerRefs === undefined ? {} : { providerRefs: parseAgentProviderRefs(options.providerRefs) }),
  });
}

export function createAgentEvidenceOutput(
  input: CreateAgentProviderEvidenceInput<"diagnostic">,
): AgentProviderEvidenceOutput {
  return Object.freeze({
    kind: "evidence" as const,
    evidence: validatedDiagnosticEvidence(createAgentProviderEvidence(input)),
  });
}

export function validateAgentProviderOutput(
  input: unknown,
): AgentProviderOutput {
  if (input === null || typeof input !== "object" || !("kind" in input)) {
    throw new TypeError("Agent provider output is invalid.");
  }
  const candidate = input as AgentProviderOutput;
  switch (candidate.kind) {
    case "event":
      return createAgentEventOutput(candidate.event, {
        ...(candidate.evidence === undefined
          ? {}
          : { evidence: candidate.evidence }),
        ...(candidate.requestContext === undefined
          ? {}
          : { requestContext: candidate.requestContext }),
      });
    case "lifecycle":
      return createAgentLifecycleOutput(candidate.lifecycle);
    case "authentication":
      return createAgentAuthenticationOutput(candidate.progress);
    case "artifact":
      return createAgentArtifactOutput(candidate.candidate, candidate);
    case "evidence":
      return Object.freeze({
        kind: "evidence" as const,
        evidence: validatedDiagnosticEvidence(candidate.evidence),
      });
    default:
      throw new TypeError("Agent provider output kind is unsupported.");
  }
}
