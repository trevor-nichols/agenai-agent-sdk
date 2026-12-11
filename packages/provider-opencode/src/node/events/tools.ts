// ------------------------------------------------------------------------------------------------
//                tools.ts - OpenCode native tool calls as canonical items over their lifetime
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import type { AgentItemStatus } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { type OpenCodeNative, openCodeProviderText, type OpenCodeRawText } from '../raw.js';
import type { OpenCodeRequestChange } from '../requests/displayMark.js';
import { OPENCODE_TOOL_RESULT_STATUS } from '../tolerance.js';
import { openCodeShellEvidence } from '../eventSessions.js';
import { openCodeFileDiffOutputs, type OpenCodeFileEvidence } from './fileChanges.js';
import type { OpenCodeEvent } from './stream.js';
import { continueOpenCodeToolDetails, openCodePermissionAsked, openCodeToolDetails, openCodeToolKey, openCodeToolReference, openCodeToolStream,
  openCodeToolRejected, openCodeToolShell, openCodeTurnShell, recordOpenCodeShell } from './toolEvidence.js';
import { classifyOpenCodeTool, openCodeMirroredText, openCodePermissionText, openCodeToolResultBehind, openCodeToolResultText, openCodeToolSnapshot,
  openCodeToolStreamsEnd } from './toolKinds.js';
import { openCodeToolEnd, openCodeToolFamily, openCodeToolOutcome, type OpenCodeClosure, type OpenCodeToolOutcome } from './toolOutcome.js';
import {
  nativeId,
  nativeRecord,
  openCodeItemId,
  openCodeOutput,
  openCodeProviderRefs,
  openCodeSessionScope,
  type OpenCodeToolEnd,
  type OpenCodeToolState,
  type OpenCodeTurnContext,
  type OpenCodeTurnState,
} from './types.js';

const TOOL_TYPES = new Set([
  'session.tool.input.started', 'session.tool.input.delta', 'session.tool.input.ended',
  'session.tool.called', 'session.tool.progress', 'session.tool.success', 'session.tool.failed',
]);

export function isOpenCodeToolEvent(type: string): boolean {
  return TOOL_TYPES.has(type);
}

export interface OpenCodeToolMappingInput {
  readonly context: OpenCodeTurnContext;
  readonly state: OpenCodeTurnState;
  readonly occurredAt: string;
  readonly workspace: string;
  readonly mcpServers: readonly OpenCodeRawText[];
}

type ToolResult = Readonly<{ metadata?: Readonly<Record<string, OpenCodeNative | undefined>>; content?: OpenCodeNative }>;

/** The one reading of a call's outcome: OpenCode's end, its result, a reject OpenCode took, and how the turn closed it. */
function outcomeOf(input: Pick<OpenCodeToolMappingInput, 'state' | 'mcpServers'>, key: string, ended: OpenCodeToolEnd | undefined,
  closedBy?: OpenCodeClosure): OpenCodeToolOutcome {
  const tool = input.state.tools.get(key) ?? input.state.carried.tools.get(key);
  return openCodeToolOutcome({ ...ended, family: tool ? openCodeToolFamily(tool.classification.kind) : 'other',
    // A call OpenCode named a shell for ran in it, even before the shell's own events say anything of it.
    ...(tool && (tool.shellId || openCodeToolShell(input.state, tool)) ? { shell: openCodeToolShell(input.state, tool) ?? {} } : {}), ...(closedBy ? { closedBy } : {}),
    rejected: (tool && openCodeToolDetails(tool).rejected) || openCodeToolRejected(input.state, key) });
}

/** OpenCode's end of one call in any session, by the tool state its scope keeps for it: its key and outcome. */
export function openCodeToolEnded(input: Pick<OpenCodeToolMappingInput, 'state' | 'mcpServers'>, sessionId: string,
  event: OpenCodeEvent): Readonly<{ key: string; status: OpenCodeToolOutcome }> | undefined {
  const callId = nativeId(event.data.id);
  const ended = openCodeToolEnd(event);
  if (!callId || !ended) return undefined;
  const key = openCodeToolKey(sessionId, callId);
  const status = outcomeOf(input, key, ended);
  return status === 'open' ? undefined : { key, status };
}

function evidenceOf(input: OpenCodeToolMappingInput, tool: OpenCodeToolState, result?: ToolResult): OpenCodeFileEvidence {
  const filePreview = openCodeToolDetails(tool).preview;
  return {
    name: tool.name, workspace: input.workspace, display: input.context.display,
    mirror: (values) => openCodeMirroredText(input.context.display, tool, values),
    ...(tool.input === undefined ? {} : { input: tool.input }),
    ...(result?.metadata === undefined ? {} : { toolMetadata: result.metadata }),
    ...(result?.content === undefined ? {} : { toolContent: result.content }),
    ...(filePreview === undefined ? {} : { filePreview }),
  };
}

function snapshotOf(input: OpenCodeToolMappingInput, tool: OpenCodeToolState, status: AgentItemStatus, result?: ToolResult,
  ended = result !== undefined) {
  const shell = openCodeToolShell(input.state, tool);
  return openCodeToolSnapshot({ ...evidenceOf(input, tool, result), itemId: tool.itemId, mcpServers: input.mcpServers, classification: tool.classification, status,
    ...(ended ? { ended: true } : {}), ...(shell ? { shell } : {}) });
}

/** The result OpenCode reported for a call it has not settled, which its item shows until the call ends. */
function pendingResult(tool: OpenCodeToolState): ToolResult | undefined {
  const ended = tool.unsettled;
  return ended && { ...(ended.toolMetadata ? { metadata: ended.toolMetadata } : {}), content: ended.content };
}

function emit(input: OpenCodeToolMappingInput, tool: OpenCodeToolState, type: 'item.started' | 'item.updated' | 'item.completed',
  native?: OpenCodeEvent): AgentProviderOutput {
  return openCodeOutput(input.context, input.occurredAt, {
    type, providerRefs: openCodeProviderRefs(input.context, openCodeToolReference(tool)), payload: tool.snapshot,
  }, native);
}

/**
 * An open call's item again when its evidence changes what it shows, and always for evidence any kind of item gets (a
 * permission OpenCode asks for it, its shell linked, created or exited): how many updates a call publishes never
 * depends on its classification.
 */
function refreshed(input: OpenCodeToolMappingInput, tool: OpenCodeToolState, native: OpenCodeEvent,
  result?: ToolResult, status = tool.snapshot.status, evidence = false): readonly AgentProviderOutput[] {
  if (tool.terminal) return [];
  const snapshot = snapshotOf(input, tool, status, result);
  if (!evidence && isDeepStrictEqual(snapshot, tool.snapshot)) return [];
  tool.snapshot = snapshot;
  return [emit(input, tool, 'item.updated', native)];
}

/** A shell is routed to its owning scope and updates only the calls that name its id. */
export function observeOpenCodeShell(scopes: readonly OpenCodeToolMappingInput[], event: OpenCodeEvent): readonly AgentProviderOutput[] {
  const created = event.type === 'shell.created';
  const id = nativeId(created ? nativeRecord(event.data.info)?.id : event.data.id);
  if (!id) return [];
  const first = scopes[0];
  const carried = [...first?.state.carried.tools.values() ?? []].find((tool) => tool.shellId === id);
  const scope = carried && first ? openCodeSessionScope(first, carried.key.split('\u0000')[0]!)
    : created ? first : scopes.find((candidate) => openCodeTurnShell(candidate.state, id) !== undefined
      || [...candidate.state.tools.values()].some((tool) => tool.shellId === id));
  if (!scope) return [];
  const resumed = carried ? resumeTool(scope, carried).outputs : [];
  const known = openCodeTurnShell(scope.state, id) ?? (carried ? openCodeToolDetails(carried).shell : undefined);
  recordOpenCodeShell(scope.state, id, openCodeShellEvidence(event, known));
  return [...resumed, ...[...scope.state.tools.values()].filter((tool) => !tool.terminal && tool.shellId === id).flatMap((tool) => settle(scope, tool, event, undefined, 'always'))];
}

function diffsOf(input: OpenCodeToolMappingInput, tool: OpenCodeToolState, evidence: OpenCodeFileEvidence,
  native?: OpenCodeEvent, changes?: OpenCodeRequestChange[]): readonly AgentProviderOutput[] {
  return openCodeFileDiffOutputs({ ...evidence, shown: openCodeToolDetails(tool).diffs, stream: openCodeToolStream(tool, 'file_change_output'),
    context: input.context, occurredAt: input.occurredAt,
    itemId: tool.itemId, providerRefs: openCodeProviderRefs(input.context, openCodeToolReference(tool)), ...(native ? { native } : {}), ...(changes ? { changes } : {}) });
}

/** Every native end and every teardown use the same outcome, including when the shell exit was the last evidence. */
function settle(input: OpenCodeToolMappingInput, tool: OpenCodeToolState, native?: OpenCodeEvent,
  closedBy?: OpenCodeClosure, refresh: 'changed' | 'always' = 'changed'): readonly AgentProviderOutput[] {
  const status = outcomeOf(input, tool.key, tool.unsettled, closedBy);
  const result = pendingResult(tool);
  if (status !== 'open') return finish(input, tool, status, result, native ?? openCodeToolDetails(tool).unsettledEvent);
  return native ? refreshed(input, tool, native, result, 'in_progress', refresh === 'always') : [];
}

function finish(input: OpenCodeToolMappingInput, tool: OpenCodeToolState, status: AgentItemStatus, result?: ToolResult,
  native?: OpenCodeEvent): readonly AgentProviderOutput[] {
  tool.terminal = true;
  tool.snapshot = snapshotOf(input, tool, status, result);
  const diffs = status === 'completed' ? diffsOf(input, tool, evidenceOf(input, tool, result), native) : [];
  return [...diffs, ...openCodeToolStreamsEnd(input, tool, openCodeToolReference(tool), native), emit(input, tool, 'item.completed', native)];
}

function permissionOutputs(input: OpenCodeToolMappingInput, tool: OpenCodeToolState, event: OpenCodeEvent,
  changes: OpenCodeRequestChange[]): readonly AgentProviderOutput[] {
  const action = event.data.action;
  if (typeof action !== 'string' || tool.terminal) return [];
  const metadata = { ...openCodeToolDetails(tool).progress, ...nativeRecord(event.data.metadata) };
  const resources = Array.isArray(event.data.resources) ? event.data.resources : [];
  const evidence = action === 'edit' || action === 'write' || Array.isArray(metadata?.files);
  if (evidence) {
    const filepath = typeof metadata.filepath === 'string' ? metadata.filepath : resources[0];
    openCodeToolDetails(tool).preview = { ...metadata, filepath };
  }
  return [
    ...refreshed(input, tool, event, undefined, tool.snapshot.status, true),
    ...(evidence ? diffsOf(input, tool, evidenceOf(input, tool), event, changes) : []),
    ...openCodePermissionText(input, tool, openCodeToolReference(tool), action, resources, metadata, event, changes),
  ];
}

/** The tool a request names, created as this turn's item when the turn has not seen it (a subagent's, say). */
export function ensureOpenCodeTool(input: OpenCodeToolMappingInput & {
  readonly sessionId: string;
  readonly callId: string;
  readonly messageId: string;
  readonly name: OpenCodeRawText;
  readonly synthetic: boolean;
  readonly requestId?: string;
}): Readonly<{ tool: OpenCodeToolState; outputs: readonly AgentProviderOutput[]; changes: readonly OpenCodeRequestChange[] }> {
  const key = openCodeToolKey(input.sessionId, input.callId);
  const existing = input.state.tools.get(key);
  const permission = input.requestId ? openCodePermissionAsked(input.state, input.requestId) : undefined;
  const carried = input.state.carried.tools.get(key);
  const itemId = openCodeItemId(input.context, 'tool', key);
  const classification = carried?.classification ?? classifyOpenCodeTool(input.name, input.mcpServers);
  const tool: OpenCodeToolState = existing ?? (carried
    ? { ...carried, itemId }
    : { key, callId: input.callId, messageId: input.messageId, name: input.name, itemId, terminal: false, classification,
      snapshot: openCodeToolSnapshot({ name: input.name, itemId, workspace: input.workspace, display: input.context.display,
        mcpServers: input.mcpServers, classification, status: input.synthetic ? 'in_progress' : 'pending' }),
      ...(input.synthetic ? { synthetic: true as const } : {}) });
  if (carried) {
    continueOpenCodeToolDetails(carried, tool);
    input.state.carried.tools.delete(key);
    // Rendered again from the call's evidence: a credential may have become known since its last item was published.
    if (!existing) tool.snapshot = snapshotOf(input, tool, 'in_progress', pendingResult(tool));
  }
  input.state.tools.set(key, tool);
  const changes: OpenCodeRequestChange[] = [];
  const outputs = [...(existing ? [] : [emit(input, tool, 'item.started')]), ...(permission ? permissionOutputs(input, tool, permission, changes) : [])];
  return { tool, outputs, changes };
}

function resumeTool(input: OpenCodeToolMappingInput, tool: OpenCodeToolState) {
  return ensureOpenCodeTool({ ...input, sessionId: input.context.nativeSessionId, callId: tool.callId,
    messageId: tool.messageId, name: tool.name, synthetic: tool.synthetic === true });
}

/** Root-session tool lifecycle: started, called with its input, then succeeded, failed or aborted. */
export function mapOpenCodeToolEvent(input: OpenCodeToolMappingInput & { readonly event: OpenCodeEvent }): readonly AgentProviderOutput[] {
  const { event } = input;
  const sessionId = nativeId(event.data.sessionID);
  const callId = nativeId(event.data.id);
  const messageId = nativeId(event.data.assistantMessageID);
  if (!sessionId || !callId || !messageId) return [];
  const key = openCodeToolKey(sessionId, callId);
  if (event.type === 'session.tool.input.started') {
    const name = typeof event.data.name === 'string' ? event.data.name : openCodeProviderText('');
    if (input.state.tools.has(key)) return [];
    return ensureOpenCodeTool({ ...input, sessionId, callId, messageId, name, synthetic: false }).outputs;
  }
  const carried = input.state.carried.tools.get(key);
  const resumed = carried && resumeTool(input, carried);
  const tool = resumed?.tool ?? input.state.tools.get(key);
  return [...resumed?.outputs ?? [], ...(tool && !tool.terminal ? mapToolUpdate(input, tool, event) : [])];
}

function mapToolUpdate(input: OpenCodeToolMappingInput, tool: OpenCodeToolState, event: OpenCodeEvent): readonly AgentProviderOutput[] {
  if (event.type === 'session.tool.called') {
    const toolInput = nativeRecord(event.data.input);
    if (toolInput) tool.input = toolInput;
    tool.snapshot = snapshotOf(input, tool, 'in_progress');
    return [emit(input, tool, 'item.updated', event)];
  }
  const metadata = nativeRecord(event.data.metadata);
  if (event.type === 'session.tool.progress' && metadata) openCodeToolDetails(tool).progress = metadata;
  const shellId = nativeId(metadata?.shellID);
  const linked = shellId !== undefined && shellId !== tool.shellId;
  if (shellId) tool.shellId = shellId;
  const ended = openCodeToolEnd(event);
  if (!ended) return event.type === 'session.tool.progress' ? settle(input, tool, event, undefined, linked ? 'always' : 'changed') : [];
  const previous = tool.unsettled;
  // A result behind the one before (older, or shorter) never moves the call's output back: that output stays where the
  // next starts, while its native details (its exit, its status) still reach the item.
  const behind = previous?.end === 'success' && ended.end === 'success' && openCodeToolResultBehind(previous.content, ended.content);
  tool.unsettled = behind ? { ...ended, content: previous.content } : ended;
  openCodeToolDetails(tool).unsettledEvent = event;
  const command = openCodeToolFamily(tool.classification.kind) === 'shell';
  // A result sent again publishes only what it adds to the one before (nothing, if it is a copy).
  const output = behind ? [] : openCodeToolResultText(input, tool, openCodeToolReference(tool), command, event,
    previous?.end === 'success' && ended.end === 'success' ? previous.content : undefined);
  // A result that moves the call to the background updates its item whatever its kind; any other that leaves it open, on change.
  const background = OPENCODE_TOOL_RESULT_STATUS.read(metadata?.status) === 'background';
  return [...output, ...settle(input, tool, event, undefined, background ? 'always' : 'changed')];
}

/** A still-running subagent owns its tool outcome across parent turns. */
export function closeOpenCodeTools(input: OpenCodeToolMappingInput & {
  readonly closedBy: OpenCodeClosure;
  readonly continuing?: boolean;
}): readonly AgentProviderOutput[] {
  const { state, context } = input;
  const carry = input.continuing === true && context.boundSessionId !== undefined;
  const continuations = carry ? [] : [...state.carried.tools.values()].filter((tool) => tool.key === openCodeToolKey(context.nativeSessionId, tool.callId))
    .flatMap((tool) => resumeTool(input, tool).outputs);
  return [...continuations, ...[...state.tools.values()].filter((tool) => !tool.terminal).flatMap((tool) => {
    if (!carry) return settle(input, tool, undefined, input.closedBy);
    const evidence = openCodeToolDetails(tool);
    evidence.shell = openCodeToolShell(input.state, tool);
    if (openCodeToolRejected(state, tool.key)) evidence.rejected = true;
    state.carried.tools.set(tool.key, tool);
    // This turn's segment ends from the call's native evidence, rendered within its bounds with the credentials known now:
    // the snapshot cached when it was published may have grown past them since. The end is the turn's, not the call's.
    return [openCodeOutput(context, input.occurredAt, {
      type: 'item.completed', providerRefs: openCodeProviderRefs(context, openCodeToolReference(tool)),
      payload: snapshotOf(input, tool, 'completed', pendingResult(tool), false),
    })];
  })];
}

/** A request's subjects end at the status their request or session gave them. */
export function completeOpenCodeTools(input: OpenCodeToolMappingInput & {
  readonly status: 'completed' | 'failed' | 'canceled';
  readonly keys: readonly string[];
}): readonly AgentProviderOutput[] {
  const outputs: AgentProviderOutput[] = [];
  for (const tool of input.state.tools.values()) {
    if (tool.terminal || !input.keys.includes(tool.key)) continue;
    outputs.push(...finish(input, tool, input.status));
  }
  return outputs;
}
