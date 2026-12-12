// ------------------------------------------------------------------------------------------------
//                mapperRequestDetails.ts - Codex approval choices and pending requests - Dependencies: approval options
// ------------------------------------------------------------------------------------------------

import {
  CODEX_PERMISSIONS_APPROVAL_METHOD,
  codexDecisionChoices,
  codexPermissionChoices,
  type CodexApprovalChoices,
} from './approvalOptions.js';
import { CODEX_MCP_ELICITATION_METHOD } from './mapperElicitation.js';
import { codexMcpToolApprovalChoices } from './mcpToolApproval.js';
import type {
  CodexPendingRequest,
  CodexProviderRequestContext,
  CodexRequestType,
  CodexRuntimeMappingContext,
  CodexRuntimeMappingHints,
} from './mapperTypes.js';
import type { CodexAppServerRequest, CodexJsonObject } from './protocol.js';
import { codexJsonRpcIdKey, codexTurnId } from './protocol.js';
import type { CodexFieldDraft } from './requestDisplay.js';

// ------------------------------------------------------------------------------------------------
//                Request Normalization
// ------------------------------------------------------------------------------------------------

export interface MappedRequestDetails {
  readonly approval?: CodexApprovalChoices;
  readonly fields?: readonly CodexFieldDraft[];
  readonly previewUrl?: string;
  readonly providerRequestContext?: CodexProviderRequestContext;
  /** Codex asked for more choices or fields than one request carries; the first are offered, and the request reports it once. */
  readonly omitted?: number;
  /** Codex asked questions that share an id; each is asked, and the request reports it once. */
  readonly sharedIds?: true;
}

export function requestType(method: string): CodexRequestType {
  if (method === 'item/tool/requestUserInput') return 'user_input';
  return method === CODEX_MCP_ELICITATION_METHOD ? 'mcp_elicitation' : 'approval';
}

function approvalChoices(method: string, params: CodexJsonObject): CodexApprovalChoices {
  if (method === CODEX_PERMISSIONS_APPROVAL_METHOD) return codexPermissionChoices(params);
  if (method === CODEX_MCP_ELICITATION_METHOD) return codexMcpToolApprovalChoices(params);
  return codexDecisionChoices(params, method === 'item/fileChange/requestApproval' ? 'file_change' : 'command');
}

/** The request context an approval prompt answers from, built from the choices it offers. */
export function codexApprovalContext(approval: CodexApprovalChoices): CodexProviderRequestContext {
  return {
    version: 1,
    approvalDecisions: approval.options.map(({ option, decision }) => [option.optionId, decision] as const),
    approvalCancel: approval.cancel,
    ...(approval.userCancel === undefined ? {} : { userCancel: approval.userCancel }),
    ...(approval.permissions === undefined ? {} : { approvalPermissions: approval.permissions }),
  };
}

export function approvalDetails(
  method: string,
  params: CodexJsonObject,
): MappedRequestDetails {
  const approval = approvalChoices(method, params);
  return { approval, providerRequestContext: codexApprovalContext(approval) };
}

export function pendingRequest(
  message: CodexAppServerRequest,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  requestKey: string,
  providerRequestContext: CodexProviderRequestContext,
  hints: CodexRuntimeMappingHints,
  type: CodexRequestType,
): CodexPendingRequest {
  const providerRequestId = codexJsonRpcIdKey(message.id);
  const providerTurnId = codexTurnId(params)
    ?? (message.method === CODEX_MCP_ELICITATION_METHOD ? hints.providerTurnId : undefined);
  if (!providerRequestId) {
    throw new Error('Codex app-server request has an invalid JSON-RPC id.');
  }
  if (!providerTurnId) {
    throw new Error('Codex app-server request is missing its provider turn id.');
  }
  return {
    turnId: context.turnId,
    providerRequestId,
    providerResponseId: message.id,
    providerTurnId,
    method: message.method,
    requestKey,
    requestType: type,
    providerRequestContext,
  };
}
