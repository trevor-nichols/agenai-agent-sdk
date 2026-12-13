// ------------------------------------------------------------------------------------------------
//                mapperToolDetails.ts - Observed Grok tool data and a stable generic projection
// ------------------------------------------------------------------------------------------------

import { grokBuildDiffBlock } from './nativeShape.js';
import { isAbsolute, relative, resolve } from 'node:path';
import {
  AGENT_PROTOCOL_SUMMARY_MAX_LENGTH,
  compareStringsByUnicodeCodePoint,
  parseAgentItemId,
  type AgentFileChange,
} from '@agen-ai/agent-protocol';
import { grokBuildCredentialText } from './credentials.js';
import { displayText } from './displayText.js';
import { containsGrokBuildSensitiveText } from './mapperPayloads.js';
import { grokBuildLocalId } from './mapperEvent.js';
import type { GrokBuildNativeTool, GrokBuildToolSnapshot, GrokBuildTurnMappingContext } from './mapperTypes.js';

const TITLE_MAX_LENGTH = 200;
const DETAIL_NAME_MAX_LENGTH = 160;
const FILE_CHANGES_MAX_LENGTH = 100;
const FILE_EDIT_TOOLS = new Set(['search_replace', 'write', 'hashline_edit', 'edit', 'delete_file', 'move_file', 'create_file']);
const FILE_EDIT_KINDS = new Set(['edit', 'write', 'delete', 'move', 'create']);
const WEB_SEARCH_TOOLS = new Set(['web_search', 'x_keyword_search', 'x_semantic_search', 'x_user_search', 'x_thread_fetch']);

export function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : {};
}

export function nativeText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** All display fields go through the raw boundary. Identity checks may still refuse publication. */
export function safeText(value: unknown, field: 'title' | 'toolName' | 'commandSummary' | 'actionSummary' | 'querySummary'):
Readonly<{ text: string; truncated: boolean }> | undefined {
  if (typeof value !== 'string') return undefined;
  const shown = displayText(value, field);
  if (containsGrokBuildSensitiveText(value) || (shown !== undefined && containsGrokBuildSensitiveText(shown))) {
    return { text: '[REDACTED]', truncated: false };
  }
  if (shown === undefined) return value.trim() ? { text: '[REDACTED]', truncated: false } : undefined;
  const maximum = field === 'title' ? TITLE_MAX_LENGTH : field === 'toolName' ? DETAIL_NAME_MAX_LENGTH : AGENT_PROTOCOL_SUMMARY_MAX_LENGTH;
  return { text: shown, truncated: value.length > maximum };
}

/** Path resolution collapses `https://` to `https:/`, which the check no longer reads as a URL, so Grok's path is checked too. */
function workspacePath(value: unknown, workspaceRoot: string | undefined, field: 'path' | 'workingPath'): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const safe = grokBuildCredentialText(value);
  if (displayText(value, field) !== safe || /[\u0000-\u001F\u007F]/u.test(value) || containsGrokBuildSensitiveText(value)) return undefined;
  let display = safe;
  if (isAbsolute(value)) {
    if (!workspaceRoot) return undefined;
    display = grokBuildCredentialText(relative(resolve(workspaceRoot), resolve(value)) || '.');
  }
  return display.length > 500 || !display || display.trim() !== display || /^[\\/]|^[A-Za-z]:[\\/]/u.test(display)
    || display.split(/[\\/]/u).includes('..') || /[\u007F-\u009F]/u.test(display)
    || (display !== value && containsGrokBuildSensitiveText(display, field)) ? undefined : display;
}

function fileChanges(update: Readonly<Record<string, unknown>>, context: GrokBuildTurnMappingContext,
  tool: GrokBuildNativeTool, prior: readonly AgentFileChange[] | undefined): readonly AgentFileChange[] {
  const changes = new Map<string, AgentFileChange['changeKind']>();
  const add = (path: unknown, changeKind: AgentFileChange['changeKind']) => {
    const display = workspacePath(path, context.workspaceRoot, 'path');
    if (display && changes.size < FILE_CHANGES_MAX_LENGTH && !changes.has(display)) changes.set(display, changeKind);
  };
  const output = record(update.rawOutput);
  const edits = record(output.EditsApplied);
  for (const entry of Array.isArray(update.content) ? update.content : []) {
    const block = grokBuildDiffBlock(entry);
    if (!block) continue;
    // Older SearchReplace updates record creation in the native result and use an empty diff baseline.
    const reportedCreation = edits.absolute_path === block.path
      && edits.tool_output_for_prompt_concise === `The file ${block.path} has been created.`;
    const created = tool.kind === 'create' || tool.nativeName === 'create_file' || reportedCreation || block.oldText == null;
    add(block.path, created ? 'created' : 'modified');
  }
  if (changes.size === 0) {
    if (prior?.length) return prior;
    const input = record(update.rawInput);
    add(input.file_path ?? input.path ?? input.target_file, 'unknown');
  }
  return [...changes].map(([path, changeKind]) => ({ path, changeKind }))
    .sort((left, right) => compareStringsByUnicodeCodePoint(left.path, right.path));
}

export function snapshotFor(
  toolCallId: string,
  tool: GrokBuildNativeTool,
  update: Readonly<Record<string, unknown>>,
  context: GrokBuildTurnMappingContext,
  previous: GrokBuildToolSnapshot | undefined,
  shownTitle: string | undefined,
): GrokBuildToolSnapshot {
  const itemId = parseAgentItemId(grokBuildLocalId('tool', toolCallId));
  const name = nativeText(tool.nativeName);
  const toolName = tool.displayName;
  const title = shownTitle ?? previous?.title ?? tool.label ?? toolName;
  const input = record(update.rawInput);
  const output = record(update.rawOutput);
  // The namespace decides: an MCP server's tool is never read as one of Grok's own by its name or kind.
  if (tool.serverName !== undefined) {
    return { itemId, title, itemKind: 'mcp_tool_call', details: { serverName: tool.serverName, toolName } };
  }
  if (name === 'run_terminal_command' || tool.kind === 'execute'
    || (tool.unknownKind && typeof output.command === 'string' && Number.isSafeInteger(output.exit_code))) {
    const command = safeText(input.command, 'commandSummary') ?? safeText(output.command, 'commandSummary');
    const workingPath = workspacePath(output.current_dir, context.workspaceRoot, 'workingPath');
    const exitCode = Number.isSafeInteger(output.exit_code) ? Number(output.exit_code) : undefined;
    const prior = previous?.itemKind === 'command_execution' ? previous.details : undefined;
    const details = {
      ...prior,
      ...(command ? { commandSummary: command.text } : {}),
      ...(workingPath ? { workingPath } : {}),
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(command?.truncated || output.truncated === true ? { truncated: true as const } : {}),
    };
    return { itemId, title, itemKind: 'command_execution', ...(Object.keys(details).length ? { details } : {}) };
  }
  if ((name !== undefined && FILE_EDIT_TOOLS.has(name)) || (tool.kind !== undefined && FILE_EDIT_KINDS.has(tool.kind))
    || (tool.unknownKind && Array.isArray(update.content) && update.content.some(grokBuildDiffBlock))) {
    const prior = previous?.itemKind === 'file_change' ? previous.details : undefined;
    const changes = fileChanges(update, context, tool, prior?.changes);
    return { itemId, title, itemKind: 'file_change', ...(changes.length ? { details: { changes } } : {}) };
  }
  if (name === 'spawn_subagent' || tool.kind === 'task') {
    const action = safeText(input.description, 'actionSummary') ?? safeText(input.prompt, 'actionSummary');
    const prior = previous?.itemKind === 'collaboration_tool_call' ? previous.details : undefined;
    return { itemId, title, itemKind: 'collaboration_tool_call', details: { ...prior, toolName, ...(action ? { actionSummary: action.text } : {}) } };
  }
  if (name !== undefined && (WEB_SEARCH_TOOLS.has(name) || name === 'web_fetch')) {
    const query = safeText(input.query, 'querySummary') ?? safeText(input.q, 'querySummary');
    const action = name === 'web_fetch' ? safeText(input.url, 'actionSummary') : undefined;
    const prior = previous?.itemKind === 'web_search' ? previous.details : undefined;
    return {
      itemId, title, itemKind: 'web_search',
      details: { ...prior, ...(query ? { querySummary: query.text } : {}), actionSummary: action?.text ?? prior?.actionSummary ?? toolName },
    };
  }
  // A sparse update may omit every clue that identified the details in an earlier update.
  return previous && previous.itemKind !== 'dynamic_tool_call'
    ? { ...previous, title }
    : { itemId, title, itemKind: 'dynamic_tool_call', details: { toolName } };
}

export function genericSnapshot(observed: GrokBuildToolSnapshot, tool: GrokBuildNativeTool): GrokBuildToolSnapshot {
  const details = record(observed.details);
  const actionSummary = details.actionSummary ?? details.commandSummary ?? details.querySummary;
  return { itemId: observed.itemId, title: observed.title, itemKind: 'dynamic_tool_call', details: {
    toolName: tool.displayName, ...(typeof actionSummary === 'string' ? { actionSummary } : {}),
    ...(details.truncated === true ? { truncated: true as const } : {}),
  } };
}

/** Specialized details that have no generic Agent Protocol slots stay attached to the same item's evidence. */
export function toolEvidence(snapshot: GrokBuildToolSnapshot, observed: GrokBuildToolSnapshot) {
  return snapshot.itemKind !== observed.itemKind && observed.details
    ? { details: observed.details } : {};
}
