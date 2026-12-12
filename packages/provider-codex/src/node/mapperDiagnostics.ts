// ------------------------------------------------------------------------------------------------
//                mapperDiagnostics.ts - Codex errors, warnings and fallback diagnostics - Dependencies: event
// ------------------------------------------------------------------------------------------------

import { codexProviderRefs, createCodexRuntimeEvent } from './mapperEvent.js';
import { codexRetryDeltaEvents } from './mapperDeltas.js';
import { assertCodexErrorNotification, codexCanonicalError } from './failureMapping.js';
import type { CodexMappedMessage, CodexRuntimeMappingContext, CodexRuntimeMappingHints } from './mapperTypes.js';
import { mapCodexWarningNotification } from './mapperWarnings.js';
import { CODEX_UNMAPPED_NOTIFICATION } from './nativeTolerance.js';
import type { CodexJsonObject } from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Public Diagnostic Mapper
// ------------------------------------------------------------------------------------------------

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
