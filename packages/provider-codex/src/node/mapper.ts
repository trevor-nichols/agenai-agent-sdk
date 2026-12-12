// ------------------------------------------------------------------------------------------------
//                mapper.ts - Codex app-server v2 mapper dispatcher - Dependencies: mapper modules
// ------------------------------------------------------------------------------------------------

import { CODEX_RAW_DISPLAY, withCodexDisplay } from './displayText.js';
import { mapCodexDeltaNotification } from './mapperDeltas.js';
import { mapCodexDiagnosticNotification } from './mapperDiagnostics.js';
import { mapCodexItemNotification } from './mapperItems.js';
import { mapCodexLifecycleNotification } from './mapperLifecycle.js';
import { mapCodexRequestResolved, mapCodexServerRequest } from './mapperRequests.js';
import { mapCodexSubagentNotification } from './mapperSubagent.js';
import type {
  CodexMappedMessage,
  CodexRuntimeMappingContext,
  CodexRuntimeMappingHints,
} from './mapperTypes.js';
import { mapCodexUpdateNotification } from './mapperUpdates.js';
import type { CodexAppServerInboundMessage, CodexJsonObject } from './protocol.js';
import {
  codexRecord,
  codexString,
  isCodexAppServerNotification,
  isCodexAppServerRequest,
} from './protocol.js';

export type {
  CodexMappedMessage,
  CodexPendingRequest,
  CodexRuntimeMappingContext,
  CodexRuntimeMappingHints,
} from './mapperTypes.js';

// ------------------------------------------------------------------------------------------------
//                Public Mapper
// ------------------------------------------------------------------------------------------------

/**
 * Native subagents run in their own threads and turns, and the turn reading their traffic publishes it
 * attributed to them (`mapperSubagent.ts`). A thread the session never saw spawned is not the session's.
 */
function otherThreadNotification(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints,
): CodexMappedMessage | null {
  const threadId = codexString(params.threadId);
  if (method === 'serverRequest/resolved' || threadId === undefined || threadId === context.providerThreadId) return null;
  return hints.observations?.threads.isSubagent(threadId) || context.unattributedThreads?.has(threadId)
    ? mapCodexSubagentNotification(method, params, context, hints)
    : { events: [] };
}

export function mapCodexAppServerMessage(
  message: CodexAppServerInboundMessage,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints = {},
): CodexMappedMessage {
  return withCodexDisplay(context.display ?? CODEX_RAW_DISPLAY, () => mapMessage(message, context, hints));
}

function mapMessage(
  message: CodexAppServerInboundMessage,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints,
): CodexMappedMessage {
  if (isCodexAppServerRequest(message)) {
    return mapCodexServerRequest(message, context, hints);
  }
  if (!isCodexAppServerNotification(message)) return { events: [] };

  const params = codexRecord(message.params);
  return otherThreadNotification(message.method, params, context, hints)
    ?? mapCodexLifecycleNotification(message.method, params, context, hints)
    ?? mapCodexItemNotification(message.method, params, context, hints)
    ?? mapCodexDeltaNotification(message.method, params, context, hints)
    ?? mapCodexUpdateNotification(message.method, params, context, hints)
    ?? mapCodexRequestResolved(message.method, params, context, hints.resolvedRequestKey)
    ?? mapCodexDiagnosticNotification(message.method, params, context, hints);
}
