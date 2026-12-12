// ------------------------------------------------------------------------------------------------
//                nativeSurfaceEntries.ts - The shape and builders of native surface dispositions (D29) - Dependencies: nativeSurfaceSchema
// ------------------------------------------------------------------------------------------------

import type { CodexNativeSurfaceKind } from './nativeSurfaceSchema.js';

// ------------------------------------------------------------------------------------------------
//                Entries
// ------------------------------------------------------------------------------------------------

/**
 * `supported`: the provider sends it or acts on it through its public driver, and `test` drives it.
 * `not_applicable`: the Agent SDK has no use for it, for the reason in `note`.
 * `protocol_gap`: the Agent Protocol or runtime cannot express it; `note` names what is missing (MS012 Workstream F).
 */
export const CODEX_NATIVE_SURFACE_STATUSES = ['supported', 'not_applicable', 'protocol_gap'] as const;
export type CodexNativeSurfaceStatus = (typeof CODEX_NATIVE_SURFACE_STATUSES)[number];

export interface CodexNativeSurfaceEntry {
  readonly kind: CodexNativeSurfaceKind;
  readonly name: string;
  readonly status: CodexNativeSurfaceStatus;
  /** A `tests/*.test.ts` file that contains `name` literally. */
  readonly test?: string;
  readonly note: string;
  /** What of a supported element the Agent Protocol cannot carry. */
  readonly gap?: string;
}

/** Entry builders for one kind; a test is named by its file stem. */
export function codexSurfaceEntries(kind: CodexNativeSurfaceKind) {
  const file = (stem: string) => `tests/${stem}.test.ts`;
  return {
    supported: (name: string, test: string, note: string, gap?: string): CodexNativeSurfaceEntry =>
      ({ kind, name, status: 'supported', test: file(test), note, ...(gap === undefined ? {} : { gap }) }),
    notApplicable: (name: string, note: string, test?: string): CodexNativeSurfaceEntry =>
      ({ kind, name, status: 'not_applicable', note, ...(test === undefined ? {} : { test: file(test) }) }),
    protocolGap: (name: string, note: string, test?: string): CodexNativeSurfaceEntry =>
      ({ kind, name, status: 'protocol_gap', note, ...(test === undefined ? {} : { test: file(test) }) }),
  };
}

// ------------------------------------------------------------------------------------------------
//                Shared Reasons
// ------------------------------------------------------------------------------------------------

/** `AgentTurnInputPart` (turns/types.ts) has text, image and content-reference parts, and no audio. */
export const NO_AUDIO = 'the Agent Protocol has no audio input part (`AgentTurnInputPart` in agent-protocol turns/types.ts) and no audio output '
  + 'stream (`AGENT_CONTENT_STREAM_KINDS`)';
/** Session operations publish only `context_compaction` items and open no requests. */
export const SESSION_OPERATION_LIMIT = 'session operations may publish only `context_compaction` items and open no requests '
  + '(`observeSessionOperationOutput` in agent-runtime sessionValidation.ts)';
export const WINDOWS_ONLY = 'Windows-only, and the provider supports macOS and Linux (D37).';
export const MCP_OAUTH = 'No Agent Protocol flow authenticates an integration: an operation returns once (`AgentOperationResult`), the '
  + 'instance\'s only sign-in flow is the provider\'s own (`AgentProviderAuthentication` in agent-runtime sessions.ts), and integrations are unsupported.';
export const THREAD_STORE = 'Manages Codex\'s stored thread list, which belongs to the user; the application owns its sessions and resumes from the binding it kept.';
