// ------------------------------------------------------------------------------------------------
//                mapperItems.ts - Codex item snapshot mapping - Dependencies: event, payloads
// ------------------------------------------------------------------------------------------------

import {
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
  type AgentItemSnapshot,
} from '@agen-ai/agent-protocol';

import { codexItemOutcome } from './itemOutcome.js';
import { codexEndedDeltaEvents, codexFileChangeDiffs, codexItemText, withCodexFilePreview } from './mapperDeltas.js';
import { codexItemId, codexProviderRefs, createCodexRuntimeEvent } from './mapperEvent.js';
import { codexItemFinalContent } from './mapperFinalContent.js';
import {
  CodexItemMappingError,
  commandDetails,
  fileChangeDetails,
  imageViewDetails,
  snapshotBase,
  webSearchDetails,
} from './mapperItemDetails.js';
import { codexNativeItemEvents, codexNativeItemSnapshot } from './mapperNativeItems.js';
import { codexDeclaredItemFields, codexDeclaresItemKind } from './nativeFields.js';
import { codexItemTypeKey } from './nativeTolerance.js';
import { safeCodexBoundedText } from './mapperPayloads.js';
import type {
  CodexMappedMessage,
  CodexRuntimeMappingContext,
  CodexRuntimeMappingHints,
} from './mapperTypes.js';
import type { CodexJsonObject } from './protocol.js';
import { codexRecord, codexString } from './protocol.js';

export { CodexItemMappingError } from './mapperItemDetails.js';

// ------------------------------------------------------------------------------------------------
//                Exact Item Construction
// ------------------------------------------------------------------------------------------------

const APPROVAL_ITEM_TYPES: Readonly<Record<string, string>> = Object.freeze({
  'item/commandExecution/requestApproval': 'commandExecution',
  'item/fileChange/requestApproval': 'fileChange',
});

/** The first known classification is stable. An unknown type can be resolved by a later native item. */
function classified(thread: unknown, id: string | undefined, reported: string, hints: CodexRuntimeMappingHints): string {
  const types = hints.observations?.itemTypes;
  if (types === undefined || id === undefined) return reported;
  const key = codexItemTypeKey(thread, id);
  const first = types.get(key);
  if (first !== undefined) return first;
  if (codexDeclaresItemKind(reported)) types.set(key, reported);
  return reported;
}

/** An approval that starts Codex's item before Codex does classifies it as the item its method names. */
export function classifyCodexApprovalItem(method: string, params: CodexJsonObject, hints: CodexRuntimeMappingHints): void {
  const type = APPROVAL_ITEM_TYPES[method];
  if (type !== undefined) classified(params.threadId, codexString(params.itemId), type, hints);
}

/** A started item is in progress whatever status it carries; only its completion or its turn's end settles it. */
function itemSnapshot(
  params: CodexJsonObject,
  completed: boolean,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints,
): AgentItemSnapshot | undefined {
  const item = codexRecord(params.item);
  const providerType = codexString(item.type) ?? 'unknown';
  const common = snapshotBase(params, item, providerType, completed ? codexItemOutcome(providerType, item) : 'in_progress');

  switch (providerType) {
    case 'userMessage': return { ...common, itemKind: 'user_message' };
    case 'agentMessage': return { ...common, itemKind: 'assistant_message' };
    case 'plan': return { ...common, itemKind: 'plan' };
    case 'reasoning': return { ...common, itemKind: 'reasoning' };
    case 'contextCompaction': return {
      ...common,
      itemKind: 'context_compaction',
      details: { trigger: hints.contextCompactionTrigger ?? 'unknown' },
    };
    case 'commandExecution': {
      const details = commandDetails(item, context);
      return {
        ...common,
        itemKind: 'command_execution',
        ...(details ? { details } : {}),
      };
    }
    case 'fileChange': {
      const details = fileChangeDetails(item.changes, context);
      return {
        ...common,
        itemKind: 'file_change',
        ...(details ? { details } : {}),
      };
    }
    case 'webSearch': {
      const details = webSearchDetails(item);
      return {
        ...common,
        itemKind: 'web_search',
        ...(details ? { details } : {}),
      };
    }
    case 'imageView': {
      const details = imageViewDetails(item, context);
      return {
        ...common,
        itemKind: 'image_view',
        ...(details ? { details } : {}),
      };
    }
    case 'enteredReviewMode': {
      const target = safeCodexBoundedText(item.review, AGENT_PROTOCOL_TEXT_MAX_LENGTH, 'review_target');
      if (!target) throw new CodexItemMappingError('codex_review_target_invalid');
      return {
        ...common,
        itemKind: 'review',
        details: {
          phase: 'entered',
          target: target.text,
          ...(target.truncated ? { truncated: true } : {}),
        },
      };
    }
    case 'exitedReviewMode': {
      const report = safeCodexBoundedText(item.review, AGENT_PROTOCOL_TEXT_MAX_LENGTH, 'review_report');
      if (!report) throw new CodexItemMappingError('codex_review_report_invalid');
      return {
        ...common,
        itemKind: 'review',
        details: {
          phase: 'exited',
          report: report.text,
          ...(report.truncated ? { truncated: true } : {}),
        },
      };
    }
    default:
      return codexNativeItemSnapshot(providerType, item, common, hints);
  }
}

// ------------------------------------------------------------------------------------------------
//                Public Item Mapper
// ------------------------------------------------------------------------------------------------

export function mapCodexItemNotification(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints = {},
): CodexMappedMessage | null {
  if (method !== 'item/started' && method !== 'item/completed') return null;
  const wire = params;
  const completed = method === 'item/completed';
  const reported = codexRecord(params.item);
  const type = classified(params.threadId, codexString(reported.id), codexString(reported.type) ?? 'unknown', hints);
  if (type !== reported.type) params = { ...params, item: codexDeclaredItemFields({ ...reported, type }, type) };
  const previewId = type === 'fileChange' ? codexItemId(params, '') : undefined;
  const mapPreview = <T>(map: () => T) => previewId !== undefined
    ? withCodexFilePreview(hints, previewId, map)
    : map();
  const mapped = mapPreview(() => itemSnapshot(params, completed, context, hints));
  const closes = completed && mapped !== undefined && mapped.status !== 'unknown';
  const nativeItem = codexRecord(params.item);
  const { events: texts, divergent } = mapped === undefined
    ? { events: [], divergent: false }
    : codexItemText(method, params, context, completed, closes);
  const diffs = nativeItem.type === 'fileChange'
    ? mapPreview(() => codexFileChangeDiffs(method, { threadId: params.threadId, turnId: params.turnId, itemId: nativeItem.id }, nativeItem.changes, context))
    : [];
  if (closes && previewId !== undefined) hints.observations?.filePreviewEdits?.delete(previewId);
  const endedDeltas = closes || (completed && mapped === undefined)
    ? codexEndedDeltaEvents(params, context, codexItemId(params, '')) : [];
  const nativeEvents = codexNativeItemEvents(method, params, context, hints);
  if (mapped === undefined) return { events: [...endedDeltas, ...nativeEvents] };
  const eventType = closes
    ? 'item.completed'
    : completed || hints.observedItemIds?.has(mapped.itemId)
      ? 'item.updated'
      : 'item.started';
  const refs = codexProviderRefs(params);
  const { fields, warnings } = closes ? codexItemFinalContent(mapped.itemId, context, method, refs) : { fields: {}, warnings: [] };
  const itemEvent = createCodexRuntimeEvent(context, method, wire, {
    type: eventType,
    providerRefs: refs,
    payload: { ...mapped, ...fields },
  }, undefined, { type, divergent: divergent || 'finalContent' in fields });
  return {
    events: completed || (eventType === 'item.updated' && hints.syntheticApprovalItemIds?.has(mapped.itemId) !== true)
      ? [...texts, ...diffs, ...endedDeltas, ...warnings, itemEvent, ...nativeEvents]
      : [itemEvent, ...texts, ...diffs, ...nativeEvents],
  };
}
