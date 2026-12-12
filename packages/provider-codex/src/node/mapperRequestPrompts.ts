// ------------------------------------------------------------------------------------------------
//                mapperRequestPrompts.ts - Codex approval subjects and request prompts - Dependencies: elicitation, payloads
// ------------------------------------------------------------------------------------------------

import { CODEX_PERMISSIONS_APPROVAL_METHOD } from './approvalOptions.js';
import { boundCodexText, codexDisplayKept, codexGuardedText, codexGuardedValue, codexJoinPublishedText, codexLiteralText,
  codexPublishedText, codexWorkspacePublishedText, type CodexPublishedText } from './displayText.js';
import {
  CODEX_MCP_ELICITATION_METHOD,
  codexMcpElicitationPrompt,
} from './mapperElicitation.js';
import { safeCodexBoundedText } from './mapperPayloads.js';
import { codexMcpToolApprovalDescription, codexMcpToolApprovalTitle } from './mcpToolApproval.js';
import type { CodexRuntimeMappingContext } from './mapperTypes.js';
import type { CodexJsonObject } from './protocol.js';
import { codexRecord, codexString } from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Request Normalization
// ------------------------------------------------------------------------------------------------

interface CodexApprovalSubject {
  readonly itemKind: 'command_execution' | 'file_change' | 'dynamic_tool_call' | 'mcp_tool_call';
  readonly kind: 'command' | 'file_change' | 'tool' | 'other';
  readonly title: CodexPublishedText;
  readonly description?: CodexPublishedText;
}

export interface CodexCommandPreview {
  readonly command?: CodexPublishedText;
  readonly cwd?: CodexPublishedText;
}

export function codexCommandPreview(params: CodexJsonObject): CodexCommandPreview {
  const command = codexPublishedText(params.command, { role: 'command', maxLength: 2_000, canonical: false });
  const cwd = codexPublishedText(params.cwd, { role: 'cwd', maxLength: 1_000, canonical: false });
  return { ...(command === undefined ? {} : { command }), ...(cwd === undefined ? {} : { cwd }) };
}

/** Codex's `NetworkApprovalProtocol` vocabulary; an unknown value is shown as Codex sent it. */
const NETWORK_PROTOCOLS: Readonly<Record<string, CodexPublishedText>> = Object.freeze({
  http: codexLiteralText('HTTP'),
  https: codexLiteralText('HTTPS'),
  socks5Tcp: codexLiteralText('SOCKS5 TCP'),
  socks5Udp: codexLiteralText('SOCKS5 UDP'),
});
/** The permission kinds Codex's `RequestPermissionProfile` defines; any other is named by its key. */
const KNOWN_PERMISSION_KINDS = new Set(['network', 'fileSystem']);
const PROTOCOL_NAME_MAX_LENGTH = 80;

export function approvalSubject(method: string, params: CodexJsonObject): CodexApprovalSubject {
  if (method === CODEX_MCP_ELICITATION_METHOD) {
    const description = codexMcpToolApprovalDescription(params);
    return { itemKind: 'mcp_tool_call', kind: 'tool', title: codexMcpToolApprovalTitle(params), ...(description ? { description } : {}) };
  }
  if (method === CODEX_PERMISSIONS_APPROVAL_METHOD) {
    return {
      itemKind: 'dynamic_tool_call',
      kind: 'other',
      title: codexLiteralText('Codex permissions'),
    };
  }
  if (method === 'item/commandExecution/requestApproval') {
    return {
      itemKind: 'command_execution',
      kind: 'command',
      title: codexLiteralText('Codex command'),
    };
  }
  if (method === 'item/fileChange/requestApproval') {
    return {
      itemKind: 'file_change',
      kind: 'file_change',
      title: codexLiteralText('Codex file changes'),
    };
  }
  return {
    itemKind: 'dynamic_tool_call',
    kind: 'tool',
    title: codexLiteralText('Codex tool'),
  };
}

function commandApprovalPrompt(params: CodexJsonObject, context: CodexRuntimeMappingContext, preview: CodexCommandPreview): CodexPublishedText {
  const networkContext = codexRecord(params.networkApprovalContext);
  const host = safeCodexBoundedText(networkContext.host, 2_000, 'host');
  const protocol = Object.hasOwn(NETWORK_PROTOCOLS, codexString(networkContext.protocol) ?? '')
    ? NETWORK_PROTOCOLS[networkContext.protocol as string]
    : codexGuardedText(networkContext.protocol, { role: 'protocol', maxLength: PROTOCOL_NAME_MAX_LENGTH, canonical: true });
  if (host) {
    if (host.text === '[REDACTED]') return codexLiteralText('Approve protected network access.');
    return protocol
      ? codexJoinPublishedText('Approve ', protocol, ' network access to ', host, '.')
      : codexJoinPublishedText('Approve network access to ', host, '.');
  }

  const command = preview.command === undefined ? undefined : boundCodexText(preview.command, { maxLength: 2_000, canonical: true });
  const workingPath = preview.cwd === undefined ? undefined : codexWorkspacePublishedText(preview.cwd, context.workingDirectory);
  if (command?.text === '[REDACTED]') {
    return workingPath
      ? codexJoinPublishedText('Approve a command containing protected credentials in ', workingPath, '.')
      : codexLiteralText('Approve a command containing protected credentials.');
  }
  if (command) {
    return workingPath
      ? codexJoinPublishedText('Approve command in ', workingPath, ': ', command)
      : codexJoinPublishedText('Approve command: ', command);
  }
  return codexLiteralText('Approve Codex command execution.');
}

function permissionsApprovalPrompt(params: CodexJsonObject): CodexPublishedText {
  const permissions = codexRecord(params.permissions);
  const network = codexRecord(permissions.network).enabled === true;
  const fileSystem = codexRecord(permissions.fileSystem);
  const entries = ['entries', 'read', 'write'].reduce((count, key) =>
    count + (Array.isArray(fileSystem[key]) ? (fileSystem[key] as unknown[]).length : 0), 0);
  const requested = [
    ...(network ? [codexLiteralText('network access')] : []),
    ...(entries > 0 ? [codexJoinPublishedText('access to ', codexGuardedValue(String(entries)),
      entries === 1 ? ' filesystem path' : ' filesystem paths')] : []),
    ...Object.entries(permissions).flatMap(([kind, value]) => KNOWN_PERMISSION_KINDS.has(kind) || value === null ? []
      : codexGuardedText(kind, { role: 'permission', maxLength: PROTOCOL_NAME_MAX_LENGTH, canonical: true }) ?? []),
  ];
  return requested.length > 0
    ? codexJoinPublishedText('Approve additional Codex permissions: ',
      ...requested.flatMap((part, index) => index === 0 ? [part] : [codexLiteralText(' and '), part]), '.')
    : codexLiteralText('Approve additional Codex permissions.');
}

function fileChangeApprovalPrompt(params: CodexJsonObject, context: CodexRuntimeMappingContext): CodexPublishedText {
  const raw = codexString(params.grantRoot);
  const grantRoot = raw !== undefined && codexDisplayKept(raw, 'path') !== undefined
    ? codexWorkspacePublishedText(codexGuardedValue(raw), context.workingDirectory) : undefined;
  return grantRoot
    ? codexJoinPublishedText('Approve file changes under ', grantRoot, '.')
    : codexLiteralText('Approve Codex file changes.');
}

/**
 * An approval prompt is Codex's canonical `reason`; an MCP form keeps Codex's exact message. A question
 * request carries its text only in its questions, so its prompt is fixed.
 */
export function requestPrompt(method: string, params: CodexJsonObject, context: CodexRuntimeMappingContext, command: CodexCommandPreview): CodexPublishedText {
  if (method === CODEX_MCP_ELICITATION_METHOD) {
    return codexMcpElicitationPrompt(params);
  }
  if (method === 'item/tool/requestUserInput') return codexLiteralText('Codex needs input to continue.');
  const explicitPrompt = safeCodexBoundedText(params.reason, 4_000, 'prompt');
  if (explicitPrompt && explicitPrompt.text !== '[REDACTED]') return explicitPrompt;

  if (method === 'item/commandExecution/requestApproval') {
    return commandApprovalPrompt(params, context, command);
  }
  if (method === 'item/fileChange/requestApproval') {
    return fileChangeApprovalPrompt(params, context);
  }
  if (method === CODEX_PERMISSIONS_APPROVAL_METHOD) {
    return permissionsApprovalPrompt(params);
  }
  return codexLiteralText('Codex needs approval to continue.');
}
