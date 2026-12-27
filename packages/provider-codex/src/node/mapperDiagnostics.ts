// ------------------------------------------------------------------------------------------------
//                mapperDiagnostics.ts - Codex errors, warnings and fallback diagnostics - Dependencies: event
// ------------------------------------------------------------------------------------------------

import { codexProviderRefs, createCodexRuntimeEvent } from './mapperEvent.js';
import { codexRetryDeltaEvents } from './mapperDeltas.js';
import { assertCodexErrorNotification, codexCanonicalError } from './failureMapping.js';
import type { CodexMappedMessage, CodexRuntimeMappingContext, CodexRuntimeMappingHints } from './mapperTypes.js';
import { isCodexWarning, mapCodexWarningNotification } from './mapperWarnings.js';
import { CODEX_UNMAPPED_NOTIFICATION } from './nativeTolerance.js';
import { codexRecord, isCodexAppServerNotification, type CodexAppServerInboundMessage, type CodexJsonObject } from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Public Diagnostic Mapper
// ------------------------------------------------------------------------------------------------

/** Protect diagnostic text before display callbacks, error classification and evidence projection. */
export function guardCodexDiagnostic(
  frame: CodexAppServerInboundMessage, protects?: (value: unknown) => boolean,
): CodexAppServerInboundMessage {
  if (!protects || !isCodexAppServerNotification(frame) || !frame.params) return frame;
  const { method, params } = frame;
  if (method === 'error' || method === 'turn/completed') {
    const turn = codexRecord(params.turn);
    const error = codexRecord(method === 'error' ? params.error : turn.error);
    if (typeof error.message !== 'string' || !protects(error.message)) return frame;
    // The mapper uses codexErrorInfo for classification and omits the native error in evidence.
    const safe = { ...error, message: 'Codex app-server reported an error.' };
    return { method, params: method === 'error' ? { ...params, error: safe } : { ...params, turn: { ...turn, error: safe } } };
  }
  if (!isCodexWarning(method, params)) return frame;
  const malformed = method === 'model/rerouted'
    ? [params.fromModel, params.toModel, params.reason].some((field) => typeof field !== 'string')
    : (method === 'modelProvider/authRecoveryStarted' || method === 'modelProvider/authRecoveryCompleted')
      && (typeof params.message !== 'string' || typeof params.provider !== 'string');
  if (!malformed && !protects(params)) return frame;
  // Keep correlation and the discriminants that make a conditional notice a warning.
  const { threadId, turnId, status, success, showBufferingUi } = params;
  return { method, params: {
    ...(threadId !== undefined && { threadId }), ...(turnId !== undefined && { turnId }),
    ...(status !== undefined && !protects(status) && { status }),
    ...(success === false && { success }), ...(showBufferingUi === true && { showBufferingUi }),
  } };
}

/**
 * Notifications a newer Codex adds, or ones with no canonical meaning (account, read-state and moderation
 * updates among them), are observed and dropped without reading their fields.
 */
export function mapCodexDiagnosticNotification(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints,
): CodexMappedMessage {
  const warning = mapCodexWarningNotification(method, params, context);
  if (warning) return warning;
  if (method === 'error') {
    assertCodexErrorNotification(params, context.providerThreadId, hints.providerTurnId);
    const error = codexCanonicalError(params.error);
    return {
      events: [...(params.willRetry === true ? codexRetryDeltaEvents(params, context) : []), createCodexRuntimeEvent(context, method, params, {
        type: params.willRetry ? 'runtime.retrying' : 'runtime.error',
        providerRefs: codexProviderRefs(params),
        payload: params.willRetry ? { owner: 'provider', error } : { error },
      })],
    };
  }
  return CODEX_UNMAPPED_NOTIFICATION;
}
