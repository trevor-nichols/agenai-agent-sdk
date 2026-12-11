// ------------------------------------------------------------------------------------------------
//                failureMapping.ts - Pinned Codex failure facts - Dependencies: protocol, safe text
// ------------------------------------------------------------------------------------------------

import { AGENT_PROTOCOL_TEXT_MAX_LENGTH, type AgentError, type AgentFailureCategory, type AgentRecoveryHint } from '@agen-ai/agent-protocol';

import { safeCodexText } from './mapperPayloads.js';
import { codexObject } from './nativeTolerance.js';
import { codexString } from './protocol.js';

type CodexFailureFacts = Readonly<{
  category: AgentFailureCategory;
  code: string;
  recovery: AgentRecoveryHint;
  status?: number;
}>;

const UNKNOWN_FAILURE: CodexFailureFacts = {
  category: 'unknown',
  code: 'codex_app_server_error',
  recovery: { kind: 'unknown' },
};
const CONFIGURATION_RECOVERY = { kind: 'user_action', action: 'change_configuration' } as const;
const STRING_FAILURES: Readonly<Record<string, CodexFailureFacts>> = {
  contextWindowExceeded: { category: 'context_limit', code: 'codex_context_window_exceeded', recovery: CONFIGURATION_RECOVERY },
  sessionBudgetExceeded: { category: 'budget_exhausted', code: 'codex_session_budget_exceeded', recovery: CONFIGURATION_RECOVERY },
  usageLimitExceeded: { category: 'quota_exhausted', code: 'codex_usage_limit_exceeded', recovery: { kind: 'user_action', action: 'review_allowance' } },
  apiKeySpendLimitExceeded: { category: 'budget_exhausted', code: 'codex_api_key_spend_limit_exceeded', recovery: { kind: 'user_action', action: 'review_allowance' } },
  projectSpendLimitExceeded: { category: 'budget_exhausted', code: 'codex_project_spend_limit_exceeded', recovery: { kind: 'user_action', action: 'review_allowance' } },
  organizationSpendLimitExceeded: {
    category: 'budget_exhausted', code: 'codex_organization_spend_limit_exceeded', recovery: { kind: 'user_action', action: 'review_allowance' },
  },
  rateLimitExceeded: { category: 'rate_limited', code: 'codex_rate_limit_exceeded', recovery: { kind: 'retry' } },
  serverOverloaded: { category: 'overloaded', code: 'codex_server_overloaded', recovery: { kind: 'retry' } },
  unauthorized: { category: 'authentication', code: 'codex_unauthorized', recovery: { kind: 'user_action', action: 'authenticate' } },
  badRequest: { category: 'invalid_request', code: 'codex_bad_request', recovery: CONFIGURATION_RECOVERY },
  tooManyDenials: { category: 'permission', code: 'codex_guardian_too_many_denials', recovery: { kind: 'none' } },
  cyberPolicy: { category: 'permission', code: 'codex_cyber_policy', recovery: { kind: 'none' } },
  bioPolicy: { category: 'permission', code: 'codex_bio_policy', recovery: { kind: 'none' } },
  inferenceHookDenied: { category: 'permission', code: 'codex_inference_hook_denied', recovery: { kind: 'none' } },
  misalignmentPolicyViolation: { category: 'permission', code: 'codex_misalignment_policy_violation', recovery: { kind: 'none' } },
  internalServerError: { category: 'provider', code: 'codex_internal_server_error', recovery: { kind: 'unknown' } },
  threadRollbackFailed: { category: 'provider', code: 'codex_thread_rollback_failed', recovery: { kind: 'unknown' } },
  sandboxError: { category: 'provider', code: 'codex_sandbox_error', recovery: { kind: 'unknown' } },
  other: UNKNOWN_FAILURE,
};
const HTTP_FAILURE_CODES: Readonly<Record<string, string>> = {
  httpConnectionFailed: 'codex_http_connection_failed',
  responseStreamConnectionFailed: 'codex_response_stream_connection_failed',
  responseStreamDisconnected: 'codex_response_stream_disconnected',
  responseTooManyFailedAttempts: 'codex_response_too_many_failed_attempts',
};

const ACTIVE_TURN_NOT_STEERABLE: CodexFailureFacts = {
  category: 'invalid_request', code: 'codex_active_turn_not_steerable', recovery: { kind: 'none' },
};

/** Codex's upstream HTTP status, when it is one; any other value classifies the failure without a status. */
function httpStatus(payload: unknown): number | undefined {
  const status = codexObject(payload)?.httpStatusCode;
  return typeof status === 'number' && Number.isInteger(status) && status >= 0 && status <= 65_535 ? status : undefined;
}

function httpFailure(tag: string, status: number | undefined): CodexFailureFacts {
  const base: CodexFailureFacts = tag === 'responseTooManyFailedAttempts'
    ? { category: 'provider', code: HTTP_FAILURE_CODES[tag]!, recovery: { kind: 'unknown' } }
    : { category: 'transport', code: HTTP_FAILURE_CODES[tag]!, recovery: { kind: 'retry' } };
  const classified: CodexFailureFacts = status === 401
    ? { ...base, category: 'authentication', recovery: { kind: 'user_action', action: 'authenticate' } }
    : status === 403
      ? { ...base, category: 'permission', recovery: { kind: 'user_action', action: 'review_access' } }
      : status === 429
        ? { ...base, category: 'rate_limited', recovery: { kind: 'retry' } }
        : base;
  return status === undefined ? classified : { ...classified, status };
}

function taggedFailure(tag: string, payload: unknown): CodexFailureFacts {
  if (Object.hasOwn(HTTP_FAILURE_CODES, tag)) return httpFailure(tag, httpStatus(payload));
  if (tag === 'activeTurnNotSteerable') return ACTIVE_TURN_NOT_STEERABLE;
  return Object.hasOwn(STRING_FAILURES, tag) ? STRING_FAILURES[tag]! : UNKNOWN_FAILURE;
}

/**
 * Codex's classification, as a bare tag or an object holding exactly one known tag beside whatever a
 * newer Codex adds; no known tag, or two, is an unknown failure.
 */
function failureFacts(value: unknown): CodexFailureFacts {
  if (typeof value === 'string') return taggedFailure(value, undefined);
  const tagged = codexObject(value) ?? {};
  const known = Object.entries(tagged).map(([tag, payload]) => taggedFailure(tag, payload))
    .filter((facts) => facts !== UNKNOWN_FAILURE);
  return known.length === 1 ? known[0]! : UNKNOWN_FAILURE;
}

/** Codex's own message, as the display policy allows it (paths and URLs included, D33). */
function safeFailureMessage(value: unknown): string {
  return safeCodexText(value, AGENT_PROTOCOL_TEXT_MAX_LENGTH, 'error_message') ?? 'Codex app-server reported an error.';
}

export function codexCanonicalError(value: unknown): AgentError {
  if (value === undefined || value === null) {
    return { ...UNKNOWN_FAILURE, message: 'Codex app-server reported an error.' };
  }
  const error = codexObject(value);
  if (error === undefined || typeof error.message !== 'string') {
    throw new Error('Codex error shape drift was observed.');
  }
  const { status, ...facts } = failureFacts(error.codexErrorInfo);
  return {
    ...facts,
    message: facts.category === 'unknown' ? 'Codex app-server reported an error.' : safeFailureMessage(error.message),
    ...(status === undefined ? {} : { context: { status: String(status) } }),
  };
}

/** Only the fields the provider reads are checked; a field a newer Codex adds never stops the turn. */
export function assertCodexErrorNotification(params: Readonly<Record<string, unknown>>, providerThreadId: string, providerTurnId?: string): void {
  if (codexObject(params.error) === undefined || typeof params.willRetry !== 'boolean'
    || codexString(params.threadId) !== providerThreadId || !codexString(params.turnId)
    || (providerTurnId !== undefined && params.turnId !== providerTurnId)) {
    throw new Error('Codex error notification correlation or shape drift was observed.');
  }
}
