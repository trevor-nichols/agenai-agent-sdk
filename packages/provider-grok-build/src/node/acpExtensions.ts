// ------------------------------------------------------------------------------------------------
//                acpExtensions.ts - xAI ACP extension methods the provider handles; others are left to ACP
// ------------------------------------------------------------------------------------------------

import {
  createAcpExtensionRegistry,
  type AcpExtensionRegistry,
} from '@agen-ai/acp-transport';
import { GROK_BUILD_BILLING_METHOD } from './accountQuota/harness.js';
import { GROK_BUILD_NATIVE_REQUEST_METHODS } from './nativeRequests.js';
import { GROK_BUILD_INTERJECT_METHOD } from './steering.js';
import { GROK_BUILD_FORK_METHOD, GROK_BUILD_SESSION_INFO_METHOD } from './sessionBranch.js';

export const GROK_BUILD_SESSIONS_LIST_METHOD = '_x.ai/sessions/list';
export const GROK_BUILD_MODELS_LIST_METHOD = '_x.ai/models/list';
export const GROK_BUILD_AUTH_INFO_METHOD = '_x.ai/auth/info';
export const GROK_BUILD_QUEUE_CHANGED_METHOD = '_x.ai/queue/changed';

// ------------------------------------------------------------------------------------------------
//                Bounded Shape Predicates
// ------------------------------------------------------------------------------------------------

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function boundedSessionId(value: unknown): boolean {
  return typeof value === 'string' && value.length >= 1 && value.length <= 160;
}

function genericNotification(value: unknown): boolean {
  return record(value) !== null;
}

function questionRequest(value: unknown): boolean {
  const params = record(value);
  return Boolean(params && boundedSessionId(params.sessionId) && Array.isArray(params.questions));
}

function questionResult(value: unknown): boolean {
  const result = record(value);
  return Boolean(result && ['accepted', 'cancelled'].includes(String(result.outcome)));
}

function planRequest(value: unknown): boolean {
  const params = record(value);
  return Boolean(params && boundedSessionId(params.sessionId));
}

function planResult(value: unknown): boolean {
  const result = record(value);
  return Boolean(result && ['approved', 'abandoned', 'request_changes'].includes(String(result.outcome)));
}

function environmentParameters(value: unknown, key: 'cwd' | 'sessionId'): boolean {
  const params = record(value);
  return params !== null && Object.keys(params).length === 1
    && typeof params[key] === 'string' && params[key].length >= 1
    && params[key].length <= (key === 'cwd' ? 4_096 : 160)
    && !/[\p{Cc}\p{Cf}]/u.test(params[key]);
}

// ------------------------------------------------------------------------------------------------
//                Registry
// ------------------------------------------------------------------------------------------------

/** The client runs with the standard unknown-extension policy, so other `_x.ai/*` traffic is ignored or refused natively. */
export function createGrokBuildAcpExtensionRegistry({ observeQueue = false, observeRoster = false } = {}): AcpExtensionRegistry {
  return createAcpExtensionRegistry([
    ...[GROK_BUILD_MODELS_LIST_METHOD, GROK_BUILD_AUTH_INFO_METHOD, ...(observeRoster ? [GROK_BUILD_SESSIONS_LIST_METHOD] : [])].map(method => ({
      method, direction: 'outbound_request' as const,
      validateParams(value: unknown) {
        const params = record(value);
        return params !== null && Object.keys(params).length === 0;
      },
      validateResult: genericNotification,
    })),
    {
      method: GROK_BUILD_BILLING_METHOD, direction: 'outbound_request',
      validateParams: genericNotification, validateResult: genericNotification,
    },
    {
      method: GROK_BUILD_NATIVE_REQUEST_METHODS.trust, direction: 'inbound_request',
      validateParams(value) {
        const params = record(value);
        return Boolean(params && boundedSessionId(params.sessionId) && typeof params.cwd === 'string'
          && typeof params.workspace === 'string' && Array.isArray(params.configKinds)
          && params.configKinds.every((kind: unknown) => typeof kind === 'string'));
      },
      validateResult: (value) => ['trust', 'reject'].includes(String(record(value)?.outcome)),
    },
    {
      method: GROK_BUILD_INTERJECT_METHOD, direction: 'outbound_request',
      validateParams: (value) => {
        const params = record(value);
        return params !== null && boundedSessionId(params.sessionId) && typeof params.text === 'string'
          && Array.isArray(params.content);
      },
      validateResult: genericNotification,
    },
    {
      method: GROK_BUILD_FORK_METHOD, direction: 'outbound_request',
      validateParams: (value) => {
        const params = record(value);
        return params !== null && boundedSessionId(params.sourceSessionId)
          && typeof params.sourceCwd === 'string' && typeof params.newCwd === 'string'
          && typeof params.targetPromptIndex === 'number' && Number.isSafeInteger(params.targetPromptIndex)
          && params.targetPromptIndex >= 0;
      },
      validateResult: genericNotification,
    },
    {
      method: GROK_BUILD_SESSION_INFO_METHOD, direction: 'outbound_request',
      validateParams: (value) => boundedSessionId(record(value)?.sessionId),
      validateResult: genericNotification,
    },
    ...(['skills', 'plugins', 'mcp', 'hooks'] as const).map((domain) => ({
      method: `_x.ai/${domain}/list`,
      direction: 'outbound_request' as const,
      validateParams: (value: unknown) => environmentParameters(value, domain === 'skills' ? 'cwd' : 'sessionId'),
      // Domain parsing belongs to the environment reader: malformed catalog metadata must not close the
      // shared session transport or erase unrelated observations.
      validateResult: () => true,
    })),
    ...['_x.ai/session_notification', '_x.ai/session/update', '_x.ai/session/prompt_complete', '_x.ai/models/update',
      ...(observeQueue ? [GROK_BUILD_QUEUE_CHANGED_METHOD] : [])]
      .map((method) => ({ method, direction: 'inbound_notification' as const, validateParams: genericNotification })),
    {
      method: '_x.ai/ask_user_question',
      direction: 'inbound_request',
      validateParams: questionRequest,
      validateResult: questionResult,
    },
    {
      method: '_x.ai/exit_plan_mode',
      direction: 'inbound_request',
      validateParams: planRequest,
      validateResult: planResult,
    },
  ]);
}
