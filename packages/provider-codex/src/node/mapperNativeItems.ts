// ------------------------------------------------------------------------------------------------
//                mapperNativeItems.ts - Codex tool, hook, subagent and image items - Dependencies: event
// ------------------------------------------------------------------------------------------------

import { AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, type AgentItemSnapshot, type AgentItemSnapshotBase } from '@agen-ai/agent-protocol';

import type { ProviderMappedProviderObservation } from '@agen-ai/provider-kit';
import { boundCodexText, codexGuardedText, codexGuardedValue } from './displayText.js';
import { CODEX_GENERATED_IMAGE_MAX_RESOURCES_PER_TURN, type CodexGeneratedImageObservation } from './generatedImages.js';
import { codexProviderRefs, createCodexRuntimeEvent } from './mapperEvent.js';
import { safeCodexBoundedText, type SafeCodexBoundedText } from './mapperPayloads.js';
import type { CodexRuntimeMappingContext, CodexRuntimeMappingHints } from './mapperTypes.js';
import { codexClassifiedItem } from './nativeTolerance.js';
import type { CodexJsonObject } from './protocol.js';
import { codexRecord, codexString } from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Item Snapshots
// ------------------------------------------------------------------------------------------------

const DETAIL_NAME_MAX_LENGTH = 160;

export const COLLABORATION_TOOL_SUMMARIES: Readonly<Record<string, string>> = Object.freeze({
  spawnAgent: 'Start a subagent',
  sendInput: 'Send input to a subagent',
  sendMessage: 'Send a message to a subagent',
  followupTask: 'Give a subagent a follow-up task',
  resumeAgent: 'Resume a subagent',
  wait: 'Wait for subagents',
  interruptAgent: 'Interrupt a subagent',
  closeAgent: 'Close a subagent',
  listAgents: 'List subagents',
});

function durationMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function name(value: unknown, role: string): SafeCodexBoundedText | undefined {
  return codexGuardedText(value, { maxLength: DETAIL_NAME_MAX_LENGTH, role, canonical: true });
}

/** Look up the native event kind by the hook run that contributed the fragment. */
function hookName(item: CodexJsonObject, hints: CodexRuntimeMappingHints): SafeCodexBoundedText | undefined {
  const fragments = Array.isArray(item.fragments) ? item.fragments : [];
  for (const fragment of fragments) {
    const runId = codexString(codexRecord(fragment).hookRunId);
    const eventName = name(runId === undefined ? undefined : hints.observations?.hookNames.get(runId), 'hook_name');
    if (eventName) return eventName;
  }
  return undefined;
}

/** Codex-native items beyond the core set; `undefined` means the item has no item of its own. */
export function codexNativeItemSnapshot(
  providerType: string,
  item: CodexJsonObject,
  common: AgentItemSnapshotBase,
  hints: CodexRuntimeMappingHints,
): AgentItemSnapshot | undefined {
  switch (providerType) {
    case 'mcpToolCall': {
      const serverName = name(item.server, 'server_name');
      const toolName = name(item.tool, 'tool_name');
      const duration = durationMs(item.durationMs);
      return {
        ...common,
        itemKind: 'mcp_tool_call',
        ...(serverName || toolName ? {
          details: {
            ...(serverName ? { serverName: serverName.text } : {}),
            ...(toolName ? { toolName: toolName.text } : {}),
            ...(serverName?.truncated || toolName?.truncated ? { truncated: true } : {}),
            ...(duration === undefined ? {} : { durationMs: duration }),
          },
        } : {}),
      };
    }
    case 'dynamicToolCall': {
      const tool = codexString(item.tool);
      const namespace = codexString(item.namespace);
      const toolName = namespace && tool
        ? boundCodexText(codexGuardedValue([namespace, { literal: '.' }, tool]),
          { maxLength: DETAIL_NAME_MAX_LENGTH, canonical: true })
        : name(tool, 'tool_name');
      const duration = durationMs(item.durationMs);
      return {
        ...common,
        itemKind: 'dynamic_tool_call',
        ...(toolName ? {
          details: {
            toolName: toolName.text,
            ...(toolName.truncated ? { truncated: true } : {}),
            ...(duration === undefined ? {} : { durationMs: duration }),
            ...(typeof item.success === 'boolean' ? { success: item.success } : {}),
          },
        } : {}),
      };
    }
    case 'sleep': {
      const duration = durationMs(item.durationMs);
      return {
        ...common,
        itemKind: 'dynamic_tool_call',
        details: { toolName: 'sleep', ...(duration === undefined ? {} : { durationMs: duration }) },
      };
    }
    case 'hookPrompt': {
      const toolName = hookName(item, hints);
      return {
        ...common,
        itemKind: 'dynamic_tool_call',
        details: { ...(toolName === undefined ? {} : { toolName: toolName.text }), ...(toolName?.truncated ? { truncated: true } : {}), actionSummary: 'Hook prompt' },
      };
    }
    case 'collabAgentToolCall': {
      const toolName = name(item.tool, 'tool_name');
      const actionSummary = COLLABORATION_TOOL_SUMMARIES[codexString(item.tool) ?? ''];
      return {
        ...common,
        itemKind: 'collaboration_tool_call',
        ...(toolName ? { details: { toolName: toolName.text, ...(toolName.truncated ? { truncated: true } : {}), ...(actionSummary ? { actionSummary } : {}) } } : {}),
      };
    }
    case 'imageGeneration': {
      const actionSummary = safeCodexBoundedText(item.revisedPrompt, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, 'image_prompt');
      return {
        ...common,
        itemKind: 'dynamic_tool_call',
        details: { toolName: 'image_generation', ...(actionSummary ? { actionSummary: actionSummary.text } : {}),
          ...(actionSummary?.truncated ? { truncated: true } : {}) },
      };
    }
    case 'subAgentActivity':
      return undefined;
    default:
      return { ...common, itemKind: 'unknown' };
  }
}

// ------------------------------------------------------------------------------------------------
//                Collaboration And Generated Resources
// ------------------------------------------------------------------------------------------------

const classifiedItem = (params: CodexJsonObject, hints: CodexRuntimeMappingHints): CodexJsonObject =>
  codexClassifiedItem(codexRecord(params.item), params.threadId, hints.observations?.itemTypes);

export function isCodexCollaborationItem(params: CodexJsonObject, hints: CodexRuntimeMappingHints = {}): boolean {
  const type = classifiedItem(params, hints).type;
  return type === 'collabAgentToolCall' || type === 'subAgentActivity';
}

/** A collaboration item from any thread of the session updates its graph, parented by that thread. */
export function codexCollaborationItemEvents(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints,
): readonly ProviderMappedProviderObservation[] {
  if (!hints.observations || !isCodexCollaborationItem(params, hints)) return [];
  const providerRefs = codexProviderRefs(params);
  return hints.observations.collaboration.observe({
    item: classifiedItem(params, hints),
    providerThreadId: context.providerThreadId,
    itemThreadId: codexString(params.threadId) ?? context.providerThreadId,
    occurredAt: context.occurredAt,
  }).map((node) => createCodexRuntimeEvent(context, method, params, {
    type: 'collaboration.updated',
    providerRefs,
    payload: { node },
  }));
}

export function codexNativeItemEvents(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints,
): readonly ProviderMappedProviderObservation[] {
  const observations = hints.observations;
  if (!observations) return [];
  const item = classifiedItem(params, hints);
  const providerRefs = codexProviderRefs(params);
  if (isCodexCollaborationItem(params, hints)) return codexCollaborationItemEvents(method, params, context, hints);
  if (item.type === 'imageGeneration') {
    const image = observations.generatedImages.observe({
      item,
      completed: method === 'item/completed',
      turnId: context.turnId,
      occurredAt: context.occurredAt,
    });
    if (image === undefined) return [];
    return [createCodexRuntimeEvent(context, method, params, image.kind === 'published'
      ? { type: 'resource.updated', providerRefs, payload: { resource: image.descriptor } }
      : {
          type: 'runtime.warning',
          providerRefs,
          payload: {
            code: 'codex_generated_image_not_published',
            message: `Codex generated more than ${CODEX_GENERATED_IMAGE_MAX_RESOURCES_PER_TURN} images in this turn; this one was not published.`,
            context: { operation: method, component: 'codex_app_server' },
          },
        }), ...subagentResult(method, params, context, observations, image)];
  }
  return [];
}

/** A subagent's available image is one of its results, which its collaboration node lists once terminal. */
function subagentResult(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  observations: NonNullable<CodexRuntimeMappingHints['observations']>,
  image: CodexGeneratedImageObservation,
): readonly ProviderMappedProviderObservation[] {
  const threadId = codexString(params.threadId);
  if (image.kind !== 'published' || image.descriptor.status !== 'available' || threadId === undefined
    || !observations.threads.isSubagent(threadId)) return [];
  const node = observations.collaboration.result({
    threadId,
    resourceId: image.descriptor.resourceId,
    ...(image.descriptor.artifactId === undefined ? {} : { artifactId: image.descriptor.artifactId }),
    occurredAt: context.occurredAt,
  });
  return node === undefined ? [] : [createCodexRuntimeEvent(context, method, params, {
    type: 'collaboration.updated',
    providerRefs: codexProviderRefs(params),
    payload: { node },
  })];
}
