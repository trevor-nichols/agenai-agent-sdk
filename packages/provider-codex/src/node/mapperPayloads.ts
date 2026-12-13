// ------------------------------------------------------------------------------------------------
//                mapperPayloads.ts - Bounded Codex payload details - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import {
  boundCodexText,
  codexDisplayKept,
  codexShownWorkspacePath,
  type CodexWorkspaceDisplayPath,
  codexDisplaySensitiveKey,
  codexDisplayUnchanged,
  codexGuardedValue,
  codexHasStreamProjection,
  codexIsWholeCredential,
  codexReportCredentialOmission,
  codexPublishedChunks,
  codexPublishedText,
  codexRecheckProjection,
  codexStreamProjection,
  codexWithoutCredentials,
  type CodexPublishedText,
  type CodexTextHold,
  type CodexTextSource,
} from './displayText.js';
import type { CodexJsonObject } from './protocol.js';
import { codexRecord, codexString } from './protocol.js';
import { summarizeCodexDiff } from './diffSummary.js';
import { codexMessageKindDeclared } from './nativeTolerance.js';
import { codexReasoningChannel } from './textChannels.js';
import { codexItemIdentifiers, codexSourceIdentifiers, type CodexEvidenceProjection } from './nativeEvidenceIds.js';

export { summarizeCodexDiff, type CodexDiffSummary } from './diffSummary.js';

// ------------------------------------------------------------------------------------------------
//                Display Helpers
// ------------------------------------------------------------------------------------------------

const CODEX_TEXT_PREVIEW_MAX_LENGTH = 1_000;
const CODEX_CANONICAL_SUMMARY_MAX_LENGTH = 2_000;
const CODEX_CANONICAL_TEXT_MAX_LENGTH = 4_000;
const CODEX_SOURCE_STRING_MAX_LENGTH = 8_000;
const CODEX_SOURCE_TEXT_BOUND = { maxLength: CODEX_SOURCE_STRING_MAX_LENGTH, canonical: false } as const;
const NATIVE_STRUCTURAL_FIELDS = new Set([
  'action', 'approvalPolicy', 'approvalsReviewer', 'availableDecisions', 'decision', 'defaultReasoningEffort', 'eventName',
  'executionMode', 'failureReason', 'fromModel', 'handlerType', 'kind', 'mode', 'model', 'modelProvider', 'namespace',
  'persist', 'phase', 'protocol', 'reasoningEffort', 'scope', 'server', 'status', 'suggest_type', 'toModel', 'tool', 'tool_id', 'type',
]);
const NATIVE_IDENTITY_FIELD = /^(?:id|name|serverName|jsonRpcId|(?:\w+)(?:Id|Ids|_id|_ids))$/u;

export type SafeCodexBoundedText = CodexPublishedText;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

type CodexProjectionIdentity = Readonly<{ thread: string; item: string }>;
type ProjectItem = (item: CodexJsonObject) => CodexProjectionIdentity;
type EvidenceField = Readonly<{ type: string; fields: readonly string[]; omit: boolean; identity?: CodexProjectionIdentity }> | 'guarded' | 'schema_data';

function projectStream(identity: CodexProjectionIdentity, field: string, type: string, value: unknown): unknown {
  if (field === 'summary' || field === 'content') {
    if (!Array.isArray(value)) return undefined;
    const stream = field === 'summary' ? 'reasoning_summary' : 'reasoning_text';
    const publicText = codexStreamProjection({ ...identity, stream }) ?? '';
    const rechecked = codexRecheckProjection(publicText);
    if (rechecked !== publicText) return [rechecked];
    const parts = value.map((_part, index) => codexStreamProjection({ ...identity, stream, channel: codexReasoningChannel(field, index) }) ?? '');
    return parts.join('') === publicText ? parts : [publicText];
  }
  const stream = type === 'commandExecution' ? 'command_output' : type === 'plan' ? 'plan_text' : 'assistant_text';
  return typeof value === 'string' ? codexStreamProjection({ ...identity, stream }) ?? '' : null;
}

function sanitizeCodexDiagnosticValue(value: unknown, depth = 0, field = '', snapshot?: EvidenceField, identifiers?: ReturnType<typeof codexSourceIdentifiers>): unknown {
  if (depth > 8) return '[MaxDepth]';
  const alreadyGuarded = snapshot === 'guarded';
  const schemaData = snapshot === 'schema_data';
  const structural = schemaData || NATIVE_STRUCTURAL_FIELDS.has(field) || NATIVE_IDENTITY_FIELD.test(field);
  if (typeof value === 'string') {
    if (alreadyGuarded) return codexRecheckProjection(value);
    if (structural) return boundCodexText(codexGuardedValue(value), CODEX_SOURCE_TEXT_BOUND)!.text;
    return codexPublishedText(value, { role: 'diagnostic', maxLength: CODEX_SOURCE_STRING_MAX_LENGTH, canonical: false })!.text;
  }
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every((item) => typeof item === 'string')) {
      if (alreadyGuarded) return value.map((item) => codexRecheckProjection(item));
      const items = value.map((item) => codexGuardedValue(item));
      const shown = structural || codexDisplayUnchanged(items.map(({ text }) => text).join(' '), 'diagnostic');
      return items.map((item) => {
        if (!shown) return '[REDACTED]';
        return boundCodexText(item, CODEX_SOURCE_TEXT_BOUND)!.text;
      });
    }
    return value.map((item) => sanitizeCodexDiagnosticValue(item, depth + 1, field, schemaData ? snapshot : undefined, identifiers));
  }
  if (!isRecord(value)) return value;
  if (identifiers?.threadMaps.has(value)) {
    // The evidence transport treats sensitive-looking object keys as field names. Put the native IDs in values.
    return Object.entries(value).map(([threadId, state]) => ({
      threadId, state: sanitizeCodexDiagnosticValue(state, depth + 1, '', undefined, identifiers),
    }));
  }

  return Object.fromEntries(
    Object.entries(value).flatMap(([nativeKey, nestedValue]) => {
      // Bounded data withholds a value whose key looks sensitive, so a credential in a key would withhold it.
      const machine = identifiers?.fields.get(value)?.get(nativeKey);
      if (machine) {
        if (machine === 'schema_data') {
          return [[nativeKey, sanitizeCodexDiagnosticValue(nestedValue, depth + 1, nativeKey, machine)]];
        }
        if (machine === 'optional' && typeof nestedValue === 'string' && codexIsWholeCredential(nestedValue)) {
          codexReportCredentialOmission('codex_credential_optional_reference_omitted');
          return [];
        }
        return [[nativeKey, nestedValue]];
      }
      const key = identifiers?.keys.get(value)?.has(nativeKey) ? nativeKey : codexWithoutCredentials(nativeKey);
      const streamed = typeof snapshot === 'object' && snapshot.fields.includes(nativeKey);
      if (streamed && snapshot.omit) return [];
      const identity = streamed ? snapshot.identity : undefined;
      const projected = streamed && identity ? projectStream(identity, nativeKey, snapshot.type, nestedValue) : nestedValue;
      return [[key, codexDisplaySensitiveKey(key) ? '[REDACTED]'
        : sanitizeCodexDiagnosticValue(projected, depth + 1, nativeKey, identity ? 'guarded' : schemaData ? snapshot : undefined, identifiers)]];
    }),
  );
}

function sanitizeSourceRecord(method: string, value: unknown, projection?: CodexEvidenceProjection): Record<string, unknown> {
  const sanitized = sanitizeCodexDiagnosticValue(value, 0, '', undefined, codexSourceIdentifiers(method, value, projection));
  return isRecord(sanitized) ? sanitized : { value: sanitized };
}

export type CodexItemEvidence = Readonly<{ type: string; divergent: boolean }>;

export function codexMirroredTextFields(type: string): readonly string[] {
  return type === 'reasoning' ? ['summary', 'content']
    : type === 'commandExecution' ? ['aggregatedOutput']
    : type === 'plan' || type === 'agentMessage' ? ['text'] : [];
}

/** A divergent copy has its own final value. A continuing copy's evidence obeys the stream guard. */
function sanitizeCodexItemEvidence(value: unknown, evidence: CodexItemEvidence, depth: number, projectItem?: ProjectItem): unknown {
  if (evidence.type === 'fileChange' && isRecord(value)) {
    const { changes, ...item } = value;
    return {
      ...codexRecord(sanitizeCodexDiagnosticValue(item, depth, 'item', undefined, codexItemIdentifiers(item, evidence.type))),
      changes: { omitted: true, fileCount: Array.isArray(changes) ? changes.length : 0 },
    };
  }
  const fields = codexMirroredTextFields(evidence.type);
  const identity = codexHasStreamProjection() ? projectItem?.(codexRecord(value)) : undefined;
  return sanitizeCodexDiagnosticValue(value, depth, 'item', { type: evidence.type, fields, omit: evidence.divergent,
    ...(identity === undefined ? {} : { identity }) }, codexItemIdentifiers(value, evidence.type));
}

export function safeCodexText(value: unknown, maxLength = CODEX_TEXT_PREVIEW_MAX_LENGTH, field = 'text'): string | undefined {
  return safeCodexBoundedText(value, maxLength, field)?.text;
}

/** A canonical protocol field: the policy sees Codex's raw value once, then surrounding whitespace and length are bounded. */
export function safeCodexBoundedText(
  value: unknown,
  maxLength: number,
  field = 'text',
): SafeCodexBoundedText | undefined {
  return codexPublishedText(value, { role: field, maxLength, canonical: true });
}

/** A field that takes any string: Codex's exact text as the policy shows it, bounded only by length. */
export function safeCodexPlainText(value: unknown, maxLength: number, field: string): string | undefined {
  return codexPublishedText(value, { role: field, maxLength, canonical: false })?.text;
}

export function safeCodexCanonicalText(value: unknown, field = 'text'): string | undefined {
  return safeCodexText(value, CODEX_CANONICAL_TEXT_MAX_LENGTH, field);
}

export function safeCodexCanonicalSummary(value: unknown, field = 'text'): string | undefined {
  return safeCodexText(value, CODEX_CANONICAL_SUMMARY_MAX_LENGTH, field);
}

export function safeCodexCommandSummaryDetails(
  value: string | undefined,
): SafeCodexBoundedText | undefined {
  return safeCodexBoundedText(value, CODEX_CANONICAL_SUMMARY_MAX_LENGTH, 'command');
}

export function codexContentDeltas(value: unknown, field = 'content_delta', hold?: CodexTextHold, from?: CodexTextSource): readonly string[] {
  return codexPublishedChunks(value, field, hold, from);
}

// ------------------------------------------------------------------------------------------------
//                Paths, Diffs, And Provider Source Evidence
// ------------------------------------------------------------------------------------------------

export function codexWorkspaceDisplayPath(value: unknown, workspaceRoot?: string): CodexWorkspaceDisplayPath {
  const rawPath = codexString(value);
  if (rawPath === undefined) return { kind: 'invalid' };
  const keptPath = codexDisplayKept(rawPath, 'path');
  if (keptPath === undefined) return { kind: 'withheld' };
  return codexShownWorkspacePath(keptPath, workspaceRoot);
}

export function safeCodexDisplayPath(value: unknown): string | undefined {
  return safeCodexWorkspaceDisplayPath(value);
}

export function safeCodexWorkspaceDisplayPath(
  value: unknown,
  workspaceRoot?: string,
): string | undefined {
  const displayPath = codexWorkspaceDisplayPath(value, workspaceRoot);
  return displayPath.kind === 'shown' ? displayPath.path : undefined;
}

export function sanitizeCodexSourcePayload(
  method: string,
  params: CodexJsonObject,
  projectItem?: ProjectItem,
  itemEvidence?: CodexItemEvidence,
  progress?: Readonly<{ message?: string }>,
  projection?: CodexEvidenceProjection,
): Record<string, unknown> {
  if (!codexMessageKindDeclared({ method })) {
    return params.jsonRpcId === undefined ? {} : { jsonRpcId: params.jsonRpcId };
  }
  if (method === 'error') {
    return sanitizeSourceRecord(method, { ...params, error: { omitted: true } });
  }
  if (method === 'model/rerouted') {
    const { reason, ...source } = params;
    return { ...sanitizeSourceRecord(method, source), ...(reason === undefined ? {} : { reason: sanitizeCodexDiagnosticValue(reason, 0, 'status') }) };
  }
  if (progress && method === 'item/mcpToolCall/progress') {
    const { message, ...source } = params;
    return { ...sanitizeSourceRecord(method, source),
      ...(message === undefined ? {} : { message: progress.message === undefined ? null : codexRecheckProjection(progress.message) }) };
  }
  if (progress && (method === 'hook/started' || method === 'hook/completed')) {
    const { statusMessage, ...run } = codexRecord(params.run);
    const source = sanitizeSourceRecord(method, { ...params, run });
    if (statusMessage !== undefined && isRecord(source.run)) {
      source.run.statusMessage = progress.message === undefined ? null : codexRecheckProjection(progress.message);
    }
    return source;
  }
  if (method === 'turn/completed' || method === 'turn/started' || method === 'turn/start') {
    const { items, ...turn } = codexRecord(params.turn);
    const source = sanitizeSourceRecord(method, { ...params, turn: { ...turn,
      ...(Array.isArray(items) || items === undefined ? {} : { items }),
      ...(method === 'turn/completed' ? { error: turn.error == null ? null : { omitted: true } } : {}),
    } });
    if (Array.isArray(items) && isRecord(source.turn)) {
      source.turn.items = items.map((value) =>
        sanitizeCodexItemEvidence(value, { type: codexString(codexRecord(value).type) ?? '', divergent: false }, 3, projectItem));
    }
    return source;
  }
  if (method === 'item/fileChange/patchUpdated') {
    const { changes, ...sourceWithoutChanges } = params;
    return {
      ...sanitizeSourceRecord(method, sourceWithoutChanges),
      changes: {
        omitted: true,
        fileCount: Array.isArray(changes) ? changes.length : 0,
      },
    };
  }
  if (method === 'item/started' || method === 'item/completed') {
    const { item, ...source } = params;
    const evidence = itemEvidence ?? { type: codexString(codexRecord(item).type) ?? '', divergent: false };
    return { ...sanitizeSourceRecord(method, source, projection),
      ...(item === undefined ? {} : { item: sanitizeCodexItemEvidence(item, evidence, 1, projectItem) }) };
  }
  if (method !== 'turn/diff/updated') return sanitizeSourceRecord(method, params);

  const { diff: _diff, ...sourceWithoutDiff } = params;
  return {
    ...sanitizeSourceRecord(method, sourceWithoutDiff),
    diff: {
      omitted: true,
      ...summarizeCodexDiff(params.diff),
    },
  };
}
