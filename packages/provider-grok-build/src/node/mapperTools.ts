// ------------------------------------------------------------------------------------------------
//                mapperTools.ts - Grok's native tools as canonical items, by Grok's own tool identity
// ------------------------------------------------------------------------------------------------

import type { AgentProviderEventOutput } from '@agen-ai/agent-runtime';
import { isDeepStrictEqual } from 'node:util';
import type { AgentItemSnapshot } from '@agen-ai/agent-protocol';

import {
  createGrokBuildRuntimeEvent,
  grokBuildLocalId,
  grokBuildProviderRefs,
  grokBuildPublishedReference,
} from './mapperEvent.js';
import { containsGrokBuildSensitiveText, grokBuildIdentifier } from './mapperPayloads.js';
import { boundGrokBuildText, displayText } from './displayText.js';
import { grokBuildReferenceId } from './credentials.js';
import { genericSnapshot, nativeText, record, safeText, snapshotFor, toolEvidence } from './mapperToolDetails.js';
import { grokBuildToolContent, observeGrokBuildToolOutput } from './mapperToolContent.js';
import {
  type GrokBuildMappedUpdate,
  type GrokBuildNativeTool,
  type GrokBuildToolStatus,
  type GrokBuildTurnMappingContext,
  type GrokBuildTurnMappingState,
} from './mapperTypes.js';

// ------------------------------------------------------------------------------------------------
//                Native Tool Vocabulary
// ------------------------------------------------------------------------------------------------

const STATUS_ORDER: Readonly<Record<GrokBuildToolStatus, number>> = {
  pending: 0,
  in_progress: 1,
  completed: 2,
  failed: 2,
  canceled: 2,
};
const TITLE_MAX_LENGTH = 200;
const DETAIL_NAME_MAX_LENGTH = 160;
const NATIVE_TOOL_KINDS = new Set([
  'read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other', 'write', 'create', 'task',
]);

function toolStatus(value: unknown): GrokBuildToolStatus | undefined {
  return value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'failed' ? value : undefined;
}

/**
 * Grok's namespace: its own tools' `grok_build`, otherwise the MCP server, named without Grok's `mcp_` prefix;
 * undefined when it names neither, as a bare prefix does. Behind that prefix, or a separator left after it, a
 * key or URL starts no word the check reads, and a bound applied first could cut a URL's `@`, so the name is
 * checked without them and whole.
 */
function toolNamespace(value: unknown): Pick<GrokBuildNativeTool, 'serverName'> | undefined {
  if (typeof value !== 'string') return undefined;
  const shown = displayText(value, 'serverName');
  const namespace = nativeText(value);
  if (!namespace) return undefined;
  if (namespace === 'grok_build') return {};
  const prefix = /^[\s\p{Cc}]*mcp[:_]/u;
  const server = value.replace(prefix, '');
  if (!nativeText(server)) return undefined;
  if (containsGrokBuildSensitiveText(server.replace(/^[^\p{L}\p{N}]+/u, ''))) return { serverName: '[REDACTED]' };
  const name = shown === undefined ? '' : boundGrokBuildText(shown.replace(prefix, '').trim(), DETAIL_NAME_MAX_LENGTH).trimEnd();
  return { serverName: name || '[REDACTED]' };
}

function nativeTool(update: Readonly<Record<string, unknown>>, shownTitle: string | undefined, previous?: GrokBuildNativeTool): GrokBuildNativeTool {
  const meta = record(record(update._meta)['x.ai/tool']);
  const wireKind = nativeText(update.kind);
  const reportedKind = nativeText(meta.kind) ?? wireKind;
  const kind = reportedKind !== undefined && NATIVE_TOOL_KINDS.has(reportedKind)
    ? reportedKind : previous?.kind ?? reportedKind;
  const unknownKind = wireKind === undefined ? previous?.unknownKind : !NATIVE_TOOL_KINDS.has(wireKind);
  const explicitName = nativeText(meta.name);
  const nativeName = explicitName
    ?? previous?.nativeName ?? (typeof update.title === 'string' && update.title.trim() ? update.title : kind ?? 'tool');
  const displayName = explicitName === undefined
    ? previous?.displayName ?? (shownTitle ? boundGrokBuildText(shownTitle.trim(), DETAIL_NAME_MAX_LENGTH).trimEnd()
      : safeText(kind, 'toolName')?.text)
    : safeText(explicitName, 'toolName')?.text ?? 'tool';
  const namespace = toolNamespace(meta.namespace);
  const serverName = namespace ? namespace.serverName : previous?.serverName;
  const label = safeText(meta.label, 'title')?.text ?? previous?.label;
  return {
    nativeName, displayName: displayName || 'tool', unknownKind,
    ...(kind === undefined ? {} : { kind }),
    ...(serverName === undefined ? {} : { serverName }),
    ...(label === undefined ? {} : { label }),
  };
}

// ------------------------------------------------------------------------------------------------
//                Mapping
// ------------------------------------------------------------------------------------------------

export function mapGrokBuildToolUpdate(input: {
  readonly update: Readonly<Record<string, unknown>>;
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
  readonly method: string;
  readonly syntheticToolKey?: string;
  readonly publishedTitle?: Readonly<{ text: string | undefined }>;
}): GrokBuildMappedUpdate {
  const toolCallId = grokBuildIdentifier(input.update.toolCallId, 'grok_build_tool_call_id_invalid');
  const toolKey = input.syntheticToolKey ?? toolCallId;
  const existing = input.state.tools.get(toolKey);
  const shownTitle = input.publishedTitle
    ? input.publishedTitle.text === undefined ? undefined : boundGrokBuildText(input.publishedTitle.text, TITLE_MAX_LENGTH)
    : safeText(input.update.title, 'title')?.text;
  const tool = nativeTool(input.update, shownTitle, existing?.native);
  const observed = snapshotFor(grokBuildReferenceId('tool', toolKey), tool, input.update, input.context, existing?.observedSnapshot, shownTitle);
  const snapshot = (existing ? existing.snapshot.itemKind === 'dynamic_tool_call' : tool.unknownKind)
    ? genericSnapshot(observed, tool) : observed;
  const status = toolStatus(input.update.status) ?? (input.update.sessionUpdate === 'tool_call_update'
    && typeof input.update.status === 'string' ? 'in_progress' : undefined);
  const providerRefs = grokBuildProviderRefs(input.context, toolCallId);
  const source = { method: input.method, payload: { sessionUpdate: input.update.sessionUpdate, toolCallId: grokBuildPublishedReference('tool', toolCallId),
    ...toolEvidence(snapshot, observed) } };
  const events = [];
  if (!existing) {
    input.state.tools.set(toolKey, { toolCallId, providerThreadId: input.context.providerThreadId, native: tool, snapshot, observedSnapshot: observed, status: 'pending' });
    events.push(createGrokBuildRuntimeEvent(input.context, input.occurredAt, source, {
      type: 'item.started', providerRefs, payload: { ...snapshot, status: 'pending' } as AgentItemSnapshot,
    }));
  }
  const tracked = input.state.tools.get(toolKey)!;
  if (STATUS_ORDER[tracked.status] === 2) return { events };
  // A kind Grok refines later keeps the item's first canonical kind.
  const nextSnapshot = snapshot.itemKind === tracked.snapshot.itemKind ? snapshot : tracked.snapshot;
  observeGrokBuildToolOutput(input.state, tracked, input.update.content);
  const next = status !== undefined && STATUS_ORDER[status] >= STATUS_ORDER[tracked.status] ? status : tracked.status;
  const changed = next !== tracked.status || !isDeepStrictEqual(nextSnapshot, tracked.snapshot)
    || !isDeepStrictEqual(observed, tracked.observedSnapshot);
  tracked.snapshot = nextSnapshot;
  tracked.observedSnapshot = observed;
  tracked.native = tool;
  if (!changed || (existing === undefined && next === 'pending')) return { events };
  tracked.status = next;
  const terminal = STATUS_ORDER[next] === 2;
  if (terminal) events.push(...grokBuildToolContent({ ...input, tool: tracked }));
  events.push(createGrokBuildRuntimeEvent(input.context, input.occurredAt, source, {
    type: terminal ? 'item.completed' : 'item.updated', providerRefs, payload: { ...nextSnapshot, status: next } as AgentItemSnapshot,
  }));
  if (next !== 'pending') {
    events.push(createGrokBuildRuntimeEvent(input.context, input.occurredAt, source, {
      type: 'progress.updated',
      providerRefs,
      payload: {
        progressId: grokBuildLocalId('tool-progress', grokBuildReferenceId('tool', toolKey)),
        kind: 'tool',
        phase: terminal ? 'completed' : 'started',
        title: nextSnapshot.title ?? 'Grok tool',
      },
    }));
  }
  return { events };
}

export function completeGrokBuildTools(input: {
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
  readonly status: 'completed' | 'failed' | 'canceled';
  readonly toolKey?: string;
}): AgentProviderEventOutput[] {
  return [...input.state.tools].flatMap(([toolKey, tool]) => {
    if (STATUS_ORDER[tool.status] === 2 || (input.toolKey !== undefined && toolKey !== input.toolKey)) return [];
    tool.status = input.status;
    const context = { ...input.context, providerThreadId: tool.providerThreadId };
    return [
      ...grokBuildToolContent({ ...input, context, tool }),
      createGrokBuildRuntimeEvent(context, input.occurredAt,
        tool.snapshot.itemKind !== tool.observedSnapshot.itemKind
          ? { method: 'session/update', payload: { toolCallId: grokBuildPublishedReference('tool', tool.toolCallId),
              ...toolEvidence(tool.snapshot, tool.observedSnapshot) } } : null, {
        type: 'item.completed',
        providerRefs: grokBuildProviderRefs(context, tool.toolCallId),
        payload: { ...tool.snapshot, status: input.status } as AgentItemSnapshot,
      }),
      createGrokBuildRuntimeEvent(context, input.occurredAt, null, {
        type: 'progress.updated',
        providerRefs: grokBuildProviderRefs(context, tool.toolCallId),
        payload: {
          progressId: grokBuildLocalId('tool-progress', grokBuildReferenceId('tool', toolKey)),
          kind: 'tool',
          phase: 'completed',
          title: tool.snapshot.title ?? 'Grok tool',
        },
      }),
    ];
  });
}
