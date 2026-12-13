// ------------------------------------------------------------------------------------------------
//                types.ts - OpenCode's own permission and question requests and their native replies
// ------------------------------------------------------------------------------------------------

import { parseAgentRequestId, type AgentRequest, type AgentRequestId, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentRequestResolutionResult } from '@agen-ai/agent-runtime';

import type { OpenCodeDraft } from '../fittedPositions.js';
import { openCodeLocalId, openCodeOutput, openCodeProviderRefs, type OpenCodeTurnContext } from '../events/types.js';

/** A value OpenCode's form answer carries (`Form.Value`). */
export type OpenCodeFormValue = string | number | boolean | readonly string[];

/** Exactly what OpenCode accepts back: its `once`, `always` or `reject`, a form answer keyed by its own keys, or its cancel. */
export type OpenCodeRequestReply =
  | Readonly<{ kind: 'permission'; decision: 'once' | 'always' | 'reject' }>
  | Readonly<{ kind: 'form_reply'; answer: Readonly<Record<string, OpenCodeFormValue>> }>
  | Readonly<{ kind: 'form_cancel' }>;

/**
 * An answer OpenCode's own validation would refuse, thrown by `answer` before anything is written. `result` is what the
 * application receives: the request stays open for another answer.
 */
export class OpenCodeAnswerRefusal extends Error {
  readonly result: AgentRequestResolutionResult;

  constructor(reason: string) {
    super(`OpenCode would refuse this answer: ${reason}.`);
    this.name = 'OpenCodeAnswerRefusal';
    this.result = Object.freeze({ status: 'rejected', requestState: 'pending', error: Object.freeze({
      code: 'opencode_question_answer_invalid', message: this.message, category: 'invalid_request', recovery: Object.freeze({ kind: 'retry' }) }) });
  }
}

/** `answering`: the application's reply is in flight; the request stays shown until OpenCode answers it. */
export type OpenCodeRequestStatus = 'waiting' | 'open' | 'answering' | 'answered' | 'withdrawn' | 'refused';

export interface OpenCodePendingRequest {
  readonly kind: 'permission' | 'question';
  /** OpenCode's own request id (`per_…` or `frm_…`). */
  readonly nativeId: string;
  /** The OpenCode session that asked: the bound session or a subagent session below it. */
  readonly sessionId: string;
  /** The tool call the request belongs to, when OpenCode named one. */
  readonly toolCallId?: string;
  readonly toolMessageId?: string;
  readonly canonicalRequestId: AgentRequestId;
  status: OpenCodeRequestStatus;
  resolutionEmitted: boolean;
  /** OpenCode settled or dropped the request while a reply was in flight. */
  endedWhileAnswering?: boolean;
  /** The application's answer until OpenCode answered it; settles after `status` says how. */
  answering?: Promise<void>;
}

export interface OpenCodeOpenedRequest {
  readonly request: OpenCodeDraft<AgentRequest>;
  readonly answer: (resolution: AgentRequestResolution) => OpenCodeRequestReply;
  readonly outputs: readonly AgentProviderOutput[];
}

export function openCodeCanonicalRequestId(context: OpenCodeTurnContext, nativeId: string): AgentRequestId {
  return parseAgentRequestId(openCodeLocalId('request', `${context.materializationRevision}\u0000${nativeId}`));
}

export function openCodeRequestOpenedOutputs(input: {
  readonly context: OpenCodeTurnContext;
  readonly occurredAt: string;
  readonly pending: OpenCodePendingRequest;
  readonly request: OpenCodeDraft<AgentRequest>;
  readonly message: string;
  readonly toolCallId?: string;
}): readonly AgentProviderOutput[] {
  const refs = openCodeProviderRefs(input.context, input.toolCallId, input.pending.nativeId);
  return [
    openCodeOutput(input.context, input.occurredAt, { type: 'request.opened', providerRefs: refs, payload: { request: input.request } },
      undefined, { version: 1, kind: input.pending.kind, nativeId: input.pending.nativeId }),
    openCodeOutput(input.context, input.occurredAt, {
      type: 'turn.state_changed', providerRefs: refs,
      payload: { state: 'waiting_for_request', requestId: input.pending.canonicalRequestId, message: input.message },
    }),
  ];
}

export function openCodeRequestWithdrawnOutputs(input: {
  readonly context: OpenCodeTurnContext;
  readonly occurredAt: string;
  readonly pending: OpenCodePendingRequest;
}): readonly AgentProviderOutput[] {
  input.pending.resolutionEmitted = true;
  return [openCodeOutput(input.context, input.occurredAt, {
    type: 'request.unavailable',
    providerRefs: openCodeProviderRefs(input.context, undefined, input.pending.nativeId),
    payload: { requestId: input.pending.canonicalRequestId, reason: 'withdrawn' },
  })];
}

export function openCodeTurnResumedOutputs(context: OpenCodeTurnContext, occurredAt: string): readonly AgentProviderOutput[] {
  return [openCodeOutput(context, occurredAt, {
    type: 'turn.state_changed', providerRefs: openCodeProviderRefs(context), payload: { state: 'running', message: 'OpenCode resumed the turn.' },
  })];
}
