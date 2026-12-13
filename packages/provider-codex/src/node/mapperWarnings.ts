// ------------------------------------------------------------------------------------------------
//                mapperWarnings.ts - Codex's warnings and degraded-state notices as runtime warnings - Dependencies: event
// ------------------------------------------------------------------------------------------------

import { AGENT_ERROR_CONTEXT_MAX_LENGTH, AGENT_PROTOCOL_TEXT_MAX_LENGTH } from '@agen-ai/agent-protocol';

import { boundCodexText, codexGuardedText, codexGuardedValue } from './displayText.js';
import { codexProviderRefs, createCodexRuntimeEvent } from './mapperEvent.js';
import { safeCodexText } from './mapperPayloads.js';
import type { CodexMappedMessage, CodexRuntimeMappingContext } from './mapperTypes.js';
import { codexRecord, codexString, type CodexJsonObject } from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Codex's Notices
// ------------------------------------------------------------------------------------------------

type CodexWarning = Readonly<{ code: string; message: string; details?: string; status?: string }>;

const message = (value: unknown, maxLength = AGENT_PROTOCOL_TEXT_MAX_LENGTH) => safeCodexText(value, maxLength, 'warning_message');
const warningStatus = (value: unknown) => typeof value === 'string'
  ? boundCodexText(codexGuardedValue(value), { maxLength: AGENT_ERROR_CONTEXT_MAX_LENGTH, canonical: true })?.text
  : undefined;

function summaryAndDetails(params: CodexJsonObject, code: string, fallback: string): CodexWarning {
  const summary = message(params.summary);
  const details = safeCodexText(params.details, AGENT_PROTOCOL_TEXT_MAX_LENGTH, 'warning_details');
  return { code, message: summary ?? details ?? fallback, ...(summary && details ? { details } : {}) };
}

/** Codex's own client's sentence for this notice, which carries no text. */
const STRICT_REVIEW_MESSAGE = 'This request requires additional safety checks, some tool calls might take extra time';

/** A server that failed or stopped starting, in Codex's own client's words when Codex sent none. */
function mcpStartup(params: CodexJsonObject): CodexWarning {
  const name = codexGuardedText(params.name, { role: 'server_name', maxLength: 200, canonical: true })?.text;
  if (params.status === 'failed') {
    const status = warningStatus(params.failureReason);
    return {
      code: 'codex_mcp_server_startup_failed',
      message: message(params.error) ?? (name === undefined ? 'An MCP server failed to start.' : `MCP client for \`${name}\` failed to start`),
      ...(status === undefined ? {} : { status }),
    };
  }
  return {
    code: 'codex_mcp_server_startup_cancelled',
    message: name === undefined ? 'MCP startup interrupted.' : `MCP startup interrupted. The following servers were not initialized: ${name}`,
  };
}

/** Codex's own client's line for a reroute, with Codex's reason as the status. */
function modelRerouted(params: CodexJsonObject): CodexWarning {
  const model = (value: unknown) => codexGuardedText(value, { role: 'model', maxLength: 200, canonical: true })?.text;
  const from = model(params.fromModel);
  const to = model(params.toModel);
  const reason = warningStatus(params.reason);
  return {
    code: 'codex_model_rerouted',
    message: from === undefined || to === undefined ? 'Codex rerouted the requested model.' : `model rerouted: ${from} -> ${to}`,
    ...(reason === undefined ? {} : { status: reason }),
  };
}

const WARNINGS: Readonly<Record<string, (params: CodexJsonObject) => CodexWarning>> = {
  warning: (params) => ({ code: 'codex_warning', message: message(params.message) ?? 'Codex app-server reported a warning.' }),
  guardianWarning: (params) => ({ code: 'codex_guardian_warning', message: message(params.message) ?? 'Codex reported a guardian warning.' }),
  configWarning: (params) => summaryAndDetails(params, 'codex_configuration_warning', 'Codex reported a configuration warning.'),
  deprecationNotice: (params) => summaryAndDetails(params, 'codex_deprecation_notice', 'Codex reported a deprecation.'),
  'modelProvider/authRecoveryStarted': (params) =>
    ({ code: 'codex_auth_recovery_started', message: message(params.message) ?? 'Codex is signing in to its model provider again.' }),
  'modelProvider/authRecoveryCompleted': (params) =>
    ({ code: 'codex_auth_recovery_completed', message: message(params.message) ?? 'Codex signed in to its model provider again.' }),
  'model/rerouted': modelRerouted,
  'model/safetyBuffering/updated': () => ({
    code: 'codex_model_safety_buffering',
    message: 'Codex is buffering the model response for safety checks.',
  }),
  'autoApprovalReview/strictReviewRequired': () => ({ code: 'codex_strict_review_required', message: STRICT_REVIEW_MESSAGE }),
  'mcpServer/startupStatus/updated': mcpStartup,
  'mcpServer/oauthLogin/completed': (params) => ({ code: 'codex_mcp_server_login_failed', message: message(params.error) ?? 'MCP sign-in failed.' }),
  'thread/status/changed': () => ({ code: 'codex_thread_system_error', message: 'Codex reported a system error on this thread.' }),
  'remoteControl/status/changed': () => ({ code: 'codex_remote_control_error', message: 'Codex reported a remote-control connection error.' }),
  'thread/realtime/error': (params) => ({ code: 'codex_realtime_error', message: message(params.message) ?? 'Codex reported a realtime error.' }),
  'thread/environment/disconnected': () => ({ code: 'codex_environment_disconnected', message: 'Codex lost its connection to an environment.' }),
};

/** Notifications that are a warning only in some states; the rest of their traffic is ordinary state. */
const WARNS_WHEN: Readonly<Record<string, (params: CodexJsonObject) => boolean>> = {
  'remoteControl/status/changed': (params) => params.status === 'errored',
  'model/safetyBuffering/updated': (params) => params.showBufferingUi === true,
  'mcpServer/startupStatus/updated': (params) => params.status === 'failed' || params.status === 'cancelled',
  'mcpServer/oauthLogin/completed': (params) => params.success === false,
  'thread/status/changed': (params) => codexRecord(params.status).type === 'systemError',
};

// ------------------------------------------------------------------------------------------------
//                Public Warning Mapper
// ------------------------------------------------------------------------------------------------

/** A notice that is a warning for the member: the turn reports it and keeps its native outcome. */
export function isCodexWarning(method: string, params: CodexJsonObject): boolean {
  return Object.hasOwn(WARNINGS, method) && (!Object.hasOwn(WARNS_WHEN, method) || WARNS_WHEN[method]!(params));
}

export function mapCodexWarningNotification(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
): CodexMappedMessage | null {
  if (!Object.hasOwn(WARNINGS, method)) return null;
  if (!isCodexWarning(method, params)) return { events: [] };
  const warning = WARNINGS[method]!(params);
  const providerRefs = codexString(params.threadId) === undefined ? undefined : codexProviderRefs(params);
  return {
    events: [warning.message, ...(warning.details === undefined ? [] : [warning.details])].map((text) => createCodexRuntimeEvent(context, method, params, {
      type: 'runtime.warning',
      ...(providerRefs === undefined ? {} : { providerRefs }),
      payload: {
        code: warning.code,
        message: text,
        context: { operation: method, component: 'codex_app_server', ...(warning.status === undefined ? {} : { status: warning.status }) },
      },
    })),
  };
}
