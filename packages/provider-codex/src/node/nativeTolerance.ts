// ------------------------------------------------------------------------------------------------
//                nativeTolerance.ts - What the provider accepts from any Codex version (D36) - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import { codexNativeReference } from './nativeReference.js';
import { codexString, type CodexJsonObject } from './protocol.js';
import { codexDeclaredItemFields } from './nativeFields.js';

// ------------------------------------------------------------------------------------------------
//                Consumed Fields
// ------------------------------------------------------------------------------------------------

/** A JSON object from Codex with whatever fields a newer Codex added; `undefined` for any other value. */
export function codexObject(value: unknown): CodexJsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as CodexJsonObject : undefined;
}

export function codexItemTypeKey(thread: unknown, id: string): string {
  return JSON.stringify([codexNativeReference(thread), codexNativeReference(id)]);
}

/** A message of another type, one this provider may not know, updates the item its first classification typed. */
export function codexClassifiedItem(item: CodexJsonObject, thread: unknown, itemTypes: ReadonlyMap<string, string> | undefined): CodexJsonObject {
  const id = codexString(item.id);
  const type = id === undefined ? undefined : itemTypes?.get(codexItemTypeKey(thread, id));
  return type === undefined || type === item.type ? item : codexDeclaredItemFields({ ...item, type }, type);
}

// ------------------------------------------------------------------------------------------------
//                Message Kinds
// ------------------------------------------------------------------------------------------------

/** What a notification kind this provider does not map publishes: nothing. None of its fields are read. */
export const CODEX_UNMAPPED_NOTIFICATION = Object.freeze({ events: Object.freeze([]) });

/**
 * Every notification and server request a recorded release's app-server schema declares (codex-cli 0.167.2 and
 * 0.172.0), and the clock read Codex makes: 0.172.0 no longer asks `currentTime/read`, which an older one still does.
 */
const CODEX_DECLARED_METHODS: ReadonlySet<string> = new Set([
  'error', 'thread/started', 'thread/status/changed', 'thread/readState/changed', 'thread/archived', 'thread/deleted',
  'thread/unarchived', 'thread/closed', 'thread/reverted', 'skills/changed', 'thread/name/updated',
  'thread/section/changed', 'thread/attachment/updated', 'thread/goal/updated', 'thread/prediction/updated',
  'thread/goal/cleared', 'thread/queue/changed', 'project/changed', 'thread/project/updated',
  'thread/environment/connected', 'thread/environment/disconnected', 'thread/settings/updated',
  'thread/tokenUsage/updated', 'turn/started', 'hook/started', 'turn/completed', 'hook/completed',
  'turn/diff/updated', 'turn/plan/updated', 'item/started', 'item/autoApprovalReview/started',
  'item/autoApprovalReview/completed', 'autoApprovalReview/strictReviewRequired', 'item/completed',
  'item/agentMessage/delta', 'item/plan/delta', 'command/exec/outputDelta', 'process/outputDelta', 'process/exited',
  'item/commandExecution/outputDelta', 'item/commandExecution/terminalInteraction', 'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated', 'serverRequest/resolved', 'item/mcpToolCall/progress',
  'mcpServer/oauthLogin/completed', 'mcpServer/startupStatus/updated', 'mcpServer/event/stream/notification',
  'account/updated', 'account/gatewayOAuth/changed', 'account/rateLimits/updated', 'app/list/updated',
  'remoteControl/status/changed', 'externalAgentConfig/import/progress', 'externalAgentConfig/import/completed',
  'fs/changed', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded', 'item/reasoning/textDelta',
  'thread/compacted', 'model/rerouted', 'model/verification', 'modelProvider/authRecoveryStarted',
  'modelProvider/authRecoveryCompleted', 'turn/moderationMetadata', 'model/safetyBuffering/updated', 'warning',
  'guardianWarning', 'deprecationNotice', 'configWarning', 'fuzzyFileSearch/sessionUpdated',
  'fuzzyFileSearch/sessionCompleted', 'thread/search/partial', 'thread/realtime/started', 'thread/realtime/itemAdded',
  'thread/realtime/item/started', 'thread/realtime/item/transcript/delta', 'thread/realtime/item/completed',
  'thread/realtime/transcript/delta', 'thread/realtime/transcript/done', 'thread/realtime/outputAudio/delta',
  'thread/realtime/sdp', 'thread/realtime/error', 'thread/realtime/closed', 'windows/worldWritableWarning',
  'windowsSandbox/setupCompleted', 'account/login/completed', 'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval', 'item/tool/requestUserInput', 'mcpServer/elicitation/request',
  'item/permissions/requestApproval', 'item/tool/call', 'account/chatgptAuthTokens/refresh', 'attestation/generate',
  'applyPatchApproval', 'execCommandApproval', 'currentTime/read',
]);

/** False for a notification or request of a kind newer than this provider, which is tolerated all the same and reported. */
export function codexMessageKindDeclared(message: object): boolean {
  const method: unknown = (message as { method?: unknown }).method;
  return typeof method !== 'string' || CODEX_DECLARED_METHODS.has(method);
}

// ------------------------------------------------------------------------------------------------
//                Turn Status
// ------------------------------------------------------------------------------------------------

export type CodexTurnStatus = 'in_progress' | 'completed' | 'failed' | 'canceled' | 'unknown';

/**
 * A Codex turn status, exactly as Codex sends it; any other value, another spelling included, is `unknown`,
 * which callers report as a failure.
 */
export function codexTurnStatus(value: unknown): CodexTurnStatus {
  switch (value) {
    case 'inProgress': return 'in_progress';
    case 'completed': return 'completed';
    case 'failed': return 'failed';
    case 'interrupted': return 'canceled';
    default: return 'unknown';
  }
}
