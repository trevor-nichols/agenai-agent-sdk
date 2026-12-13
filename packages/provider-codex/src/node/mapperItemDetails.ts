// ------------------------------------------------------------------------------------------------
//                mapperItemDetails.ts - Codex item mapping errors, common fields and structured details - Dependencies: event, payloads
// ------------------------------------------------------------------------------------------------

import type {
  AgentCommandExecutionDetails,
  AgentFileChange,
  AgentFileChangeDetails,
  AgentImageViewDetails,
  AgentItemSnapshotBase,
  AgentItemStatus,
  AgentWebSearchDetails,
} from '@agen-ai/agent-protocol';
import {
  AGENT_PROTOCOL_SUMMARY_MAX_LENGTH,
  compareStringsByUnicodeCodePoint,
  parseAgentItemId,
} from '@agen-ai/agent-protocol';
import { codexItemId } from './mapperEvent.js';
import {
  codexWorkspaceDisplayPath,
  safeCodexBoundedText,
  safeCodexCommandSummaryDetails,
  safeCodexPlainText,
  safeCodexWorkspaceDisplayPath,
} from './mapperPayloads.js';
import type { CodexRuntimeMappingContext } from './mapperTypes.js';
import { codexDeclaresItemKind } from './nativeFields.js';
import type { CodexJsonObject } from './protocol.js';
import { codexRecord, codexString } from './protocol.js';

const CODEX_FILE_CHANGE_DETAILS_MAX_BYTES = 16_000;

// ------------------------------------------------------------------------------------------------
//                Mapping Errors And Common Fields
// ------------------------------------------------------------------------------------------------

export class CodexItemMappingError extends Error {
  constructor(readonly reasonCode: string) {
    super('Codex emitted an item outside its recorded shape.');
    this.name = 'CodexItemMappingError';
  }
}

export function snapshotBase(
  params: CodexJsonObject,
  item: CodexJsonObject,
  providerType: string,
  status: AgentItemStatus,
): AgentItemSnapshotBase {
  // The function output's name remains native evidence when only its discriminator changes.
  const functionOutput = providerType === 'functionCallOutput' || (!codexDeclaresItemKind(providerType) && Object.hasOwn(item, 'output'));
  const title = functionOutput ? safeCodexPlainText(item.name, 200, 'item_title') : undefined;
  if (codexString(item.id ?? params.itemId) === undefined) throw new CodexItemMappingError(`codex_${providerType}_id_missing`);
  return {
    itemId: parseAgentItemId(codexItemId(params, '')),
    status,
    ...(title === undefined ? {} : { title }),
  };
}

function optionalSafeInteger(
  value: unknown,
  reasonCode: string,
  minimum?: number,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number'
    || !Number.isSafeInteger(value)
    || (minimum !== undefined && value < minimum)) {
    throw new CodexItemMappingError(reasonCode);
  }
  return value;
}

// ------------------------------------------------------------------------------------------------
//                Structured Details
// ------------------------------------------------------------------------------------------------

export function commandDetails(
  item: CodexJsonObject,
  context: CodexRuntimeMappingContext,
): AgentCommandExecutionDetails | undefined {
  // Codex sends the command already joined in its own quoting; nothing else is a command line.
  const command = safeCodexCommandSummaryDetails(typeof item.command === 'string' ? item.command : undefined);
  const directory = codexWorkspaceDisplayPath(item.cwd, context.workingDirectory);
  const workingPath = directory.kind === 'shown' ? directory.path : undefined;
  const exitCode = optionalSafeInteger(
    item.exitCode,
    'codex_command_exit_code_invalid',
  );
  const durationMs = optionalSafeInteger(
    item.durationMs,
    'codex_command_duration_invalid',
    0,
  );
  if (!command && !workingPath && exitCode === undefined && durationMs === undefined) {
    return undefined;
  }
  return {
    ...(command ? { commandSummary: command.text } : {}),
    ...(workingPath ? { workingPath } : {}),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(command?.truncated || directory.kind === 'unrepresentable' || directory.kind === 'withheld' ? { truncated: true } : {}),
  };
}

function fileChangeKind(change: CodexJsonObject): Readonly<{
  sourcePath: unknown;
  changeKind: AgentFileChange['changeKind'];
}> {
  const kind = codexRecord(change.kind);
  switch (codexString(kind.type)) {
    case 'add':
      return { sourcePath: change.path, changeKind: 'created' };
    case 'delete':
      return { sourcePath: change.path, changeKind: 'deleted' };
    case 'update': {
      if (kind.move_path === undefined || kind.move_path === null) {
        return { sourcePath: change.path, changeKind: 'modified' };
      }
      if (typeof kind.move_path === 'string') {
        return { sourcePath: kind.move_path, changeKind: 'renamed' };
      }
      throw new CodexItemMappingError('codex_file_change_kind_invalid');
    }
    default:
      return { sourcePath: change.path, changeKind: 'unknown' };
  }
}

export function fileChangeDetails(
  value: unknown,
  context: CodexRuntimeMappingContext,
): AgentFileChangeDetails | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new CodexItemMappingError('codex_file_changes_invalid');
  }

  const changesByPath = new Map<string, AgentFileChange['changeKind']>();
  let withheld = false;
  for (const candidate of value) {
    const normalized = fileChangeKind(codexRecord(candidate));
    const displayPath = codexWorkspaceDisplayPath(normalized.sourcePath, context.workingDirectory);
    if (displayPath.kind === 'withheld' || displayPath.kind === 'unrepresentable') {
      withheld = true;
      continue;
    }
    if (displayPath.kind === 'invalid') {
      throw new CodexItemMappingError('codex_file_change_path_invalid');
    }
    const existing = changesByPath.get(displayPath.path);
    changesByPath.set(displayPath.path, existing && existing !== normalized.changeKind ? 'unknown' : normalized.changeKind);
  }

  const canonicalChanges = [...changesByPath]
    .map(([path, changeKind]) => ({ path, changeKind }))
    .sort((left, right) =>
      compareStringsByUnicodeCodePoint(left.path, right.path));
  if (canonicalChanges.length === 0) return undefined;

  const changes: AgentFileChange[] = [];
  let serializedBytes = 0;
  for (const change of canonicalChanges) {
    if (changes.length === 100) break;
    const changeBytes = Buffer.byteLength(JSON.stringify(change), 'utf8');
    if (serializedBytes + changeBytes > CODEX_FILE_CHANGE_DETAILS_MAX_BYTES) break;
    changes.push(change);
    serializedBytes += changeBytes;
  }
  if (changes.length === 0) {
    throw new CodexItemMappingError('codex_file_change_details_oversized');
  }
  return {
    changes,
    ...(withheld || changes.length < canonicalChanges.length ? { truncated: true } : {}),
  };
}

function webActionSummary(value: unknown): string | undefined {
  switch (codexString(codexRecord(value).type)) {
    case 'search': return 'Search the web';
    case 'openPage': return 'Open a search result';
    case 'findInPage': return 'Find text in a search result';
    default: return undefined;
  }
}

export function webSearchDetails(item: CodexJsonObject): AgentWebSearchDetails | undefined {
  const query = safeCodexBoundedText(item.query, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, 'web_query');
  const actionSummary = webActionSummary(item.action);
  if (!query && !actionSummary) return undefined;
  return {
    ...(query ? { querySummary: query.text } : {}),
    ...(actionSummary ? { actionSummary } : {}),
    ...(query?.truncated ? { truncated: true } : {}),
  };
}

export function imageViewDetails(
  item: CodexJsonObject,
  context: CodexRuntimeMappingContext,
): AgentImageViewDetails | undefined {
  const filePath = safeCodexWorkspaceDisplayPath(
    item.path,
    context.workingDirectory,
  );
  return filePath ? { filePath } : undefined;
}
