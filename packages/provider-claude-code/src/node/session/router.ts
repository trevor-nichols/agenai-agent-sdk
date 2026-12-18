// ------------------------------------------------------------------------------------------------
//                router.ts - Claude Code frames to the active turn's outputs (C1 to C5, D5, checklist 4)
// ------------------------------------------------------------------------------------------------
// Messages that carry `agent_id` (or, on SDKs before 0.3.292, `parent_tool_use_id`) belong to a
// subagent: its text, tool calls and file changes become its own items, attributed through
// `providerRefs.conversationId` naming the subagent, and never change the parent's items or plan. The
// collaboration graph is updated at ingress (`claudeCodeIngressNodes`), whether or not a turn runs.
// Unknown statuses never close an item: it stays open until known evidence, or the turn's teardown.

import { parseAgentProviderConversationId, type AgentItemSnapshot, type AgentProviderRefs } from '@agen-ai/agent-protocol';

import { claudeCodeWholeStreamText } from '../credentials.js';
import { displayStreamText, displayText, displayTextOr } from '../displayText.js';
import { claudeCodeError } from '../errors.js';
import type { ClaudeCodeCollaborationGraph, CollaborationNode } from '../mapping/collaboration.js';
import { createClaudeCodeContentMapper } from '../mapping/content.js';
import { claudeCodeItemOutcome, claudeCodeReportedOutcome } from '../mapping/outcome.js';
import { claudeCodeToolSnapshot, type ClaudeCodeToolUse } from '../mapping/tools.js';
import type { ClaudeCodePlanTasks } from '../mapping/plans.js';
import { claudeCodeNotices } from '../messages/notices.js';
import { nativeArray, nativeCount, nativeRecord, nativeString, type NativeRecord } from '../sdk/contracts.js';
import { claudeCodeEventDigest, claudeCodePieceId, createClaudeCodeTerminalEvents, type ClaudeCodeTerminalEvents } from '../mapping/repeats.js';
import type { ClaudeCodeSessionState } from './state.js';
import {
  claudeCodeCumulativeOutputStream, completeClaudeCodeTool, progressClaudeCodeTool, startClaudeCodeTool, streamClaudeCodeTool, type ClaudeCodeScope,
} from './toolRouting.js';
import type { ClaudeCodeTurnState } from './turn.js';

export interface ClaudeCodeRouterContext {
  readonly state: ClaudeCodeSessionState;
  readonly graph: ClaudeCodeCollaborationGraph;
  readonly cwd: string;
  /** Background Bash calls whose item completed when Claude moved them to the background. */
  readonly backgroundCommands: Map<string, ClaudeCodeToolUse>;
  readonly planTasks: ClaudeCodePlanTasks;
  readonly onToolStarted: () => void;
  /** Turns whose own compact_boundary arrived after their prompt was dispatched. */
  readonly compacted: Set<string>;
  /** The summary Claude wrote for each turn's own compaction. */
  readonly compactSummaries?: Map<string, string>;
  /** A content-free diagnostic: a tool's result replayed (dropped) or delivered after its first (published apart). */
  readonly report?: (reasonCode: string) => void;
}

/** Claude's documented task and hook outcomes; claudeCodeItemOutcome decides every item's status from them. */
const TASK_OUTCOMES = Object.freeze({ success: ['completed'], failure: ['failed'], canceled: ['stopped', 'killed', 'cancelled', 'canceled'] });
const HOOK_OUTCOMES = Object.freeze({ success: ['success'], failure: ['error'], canceled: ['cancelled'] });

// SDKRateLimitInfo.rateLimitType. The retry can precede the reset, even by hours.
const USAGE_LIMIT_TYPES = new Set(['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included', 'overage']);

function isUsageLimitRetry(value: unknown): boolean {
  const { resets_at, rate_limit_type } = nativeRecord(value);
  return (nativeCount(resets_at) ?? 0) > 0
    && (rate_limit_type === undefined || (typeof rate_limit_type === 'string' && USAGE_LIMIT_TYPES.has(rate_limit_type)));
}

/** The subagent a frame belongs to, by Claude's own agent id (the task id), else by its parent tool use. */
function subagentKey(context: ClaudeCodeRouterContext, message: NativeRecord): string | undefined {
  const parent = nativeString(message.parent_tool_use_id);
  return nativeString(message.agent_id) ?? (parent ? context.graph.taskForToolUse(parent) ?? parent : undefined);
}

/** The public reference of a subagent's own conversation (Claude's sidechain), on its items and its node. */
export function claudeCodeSubagentRefs(taskId: string): AgentProviderRefs {
  return { conversationId: parseAgentProviderConversationId(`claude-agent:${taskId}`) };
}

function scopeFor(context: ClaudeCodeRouterContext, turn: ClaudeCodeTurnState, message: NativeRecord): ClaudeCodeScope {
  const key = subagentKey(context, message);
  if (!key) return { outputs: turn.outputs, content: turn.content, child: false };
  let scope = turn.children.get(key);
  if (!scope) {
    const outputs = turn.outputs.attributed(claudeCodeSubagentRefs(key));
    scope = { outputs, content: createClaudeCodeContentMapper(outputs), child: true };
    turn.children.set(key, scope);
  }
  return scope;
}

/** Graph changes a frame causes, applied at ingress: held terminal updates it settles, then its own change. */
export function claudeCodeIngressNodes(context: ClaudeCodeRouterContext, message: NativeRecord): readonly CollaborationNode[] {
  const nodes = [...context.graph.settlePending(message)];
  if (message.type === 'system' && typeof message.subtype === 'string' && message.subtype.startsWith('task_')) {
    const node = context.graph.task(message);
    if (node) nodes.push(node);
  }
  return nodes;
}

/** The terminal events routed in the session (repeats.ts): an identical repeat is dropped, a changed one published. */
const routedTerminals = new WeakMap<ClaudeCodeRouterContext, ClaudeCodeTerminalEvents>();
const terminalsOf = (context: ClaudeCodeRouterContext) => {
  let seen = routedTerminals.get(context);
  if (!seen) routedTerminals.set(context, seen = createClaudeCodeTerminalEvents());
  return seen;
};

const seenEnvelopes = new WeakMap<ClaudeCodeRouterContext, Set<string>>();
export function replayedClaudeCodeEnvelope(context: ClaudeCodeRouterContext, message: NativeRecord): boolean {
  if (message.type !== 'stream_event' && !(message.type === 'system' && (message.subtype === 'hook_started' || message.subtype === 'task_started'))) return false;
  const envelope = nativeString(message.uuid);
  const native = nativeRecord(message.event);
  const messageId = nativeString(message.api_message_id);
  const position = native.type === 'content_block_start' && messageId && typeof native.index === 'number'
    ? JSON.stringify([messageId, native.index, message.parent_tool_use_id, message.agent_id]) : undefined;
  if (!envelope && !position) return false;
  let seen = seenEnvelopes.get(context);
  if (!seen) seenEnvelopes.set(context, seen = new Set());
  const repeated = Boolean((envelope && seen.has(envelope)) || (position && seen.has(position)));
  if (envelope) seen.add(envelope);
  if (position) seen.add(position);
  return repeated;
}

/** Route one output-producing frame into the active turn; its graph change was applied at ingress. */
export function routeClaudeCodeFrame(context: ClaudeCodeRouterContext, turn: ClaudeCodeTurnState, message: NativeRecord): void {
  const scope = scopeFor(context, turn, message);
  for (const notice of claudeCodeNotices(message)) scope.outputs.event({ type: 'runtime.warning', payload: notice });
  switch (message.type) {
    case 'stream_event':
      scope.content.stream(nativeRecord(message.event), nativeString(message.api_message_id));
      streamClaudeCodeTool(context, turn, scope, nativeRecord(message.event));
      return;
    case 'assistant': {
      // Only an identical repeat of a frame (its native identity and its exact form) is dropped; a changed one is further pieces of its message.
      const identity = nativeString(message.uuid);
      if (identity && terminalsOf(context).repeated(`assistant:${identity}`, message)) return context.report?.('claude_code_frame_replayed');
      for (const block of scope.content.assistant(message)) startClaudeCodeTool(context, turn, scope, block);
      return;
    }
    case 'user': {
      if (message.isReplay === true) return;
      // The summary Claude writes for its own compaction, which the operation publishes as its output.
      const text = nativeRecord(message.message).content;
      if (message.isSynthetic === true && typeof text === 'string' && context.compacted.has(turn.turnId)) context.compactSummaries?.set(turn.turnId, text);
      const uuid = nativeString(message.uuid);
      for (const [index, value] of nativeArray(text).entries()) {
        const block = nativeRecord(value);
        if (block.type === 'tool_result' || typeof block.tool_use_id === 'string') completeClaudeCodeTool(context, turn, scope, block, message.tool_use_result, uuid && `${uuid}:${index}`);
      }
      return;
    }
    case 'tool_progress':
      return progressClaudeCodeTool(context, turn, scope, message);
    case 'system':
      return routeSystem(context, turn, scope, message);
    default:
      return;
  }
}

function routeSystem(context: ClaudeCodeRouterContext, turn: ClaudeCodeTurnState, scope: ClaudeCodeScope, message: NativeRecord): void {
  const outputs = scope.outputs;
  switch (message.subtype) {
    case 'status':
      if (message.status === 'compacting' && !turn.compactionItemId) {
        turn.compactionItemId = `claude-compaction:${turn.ordinal}:${turn.tools.size}`;
        outputs.item('item.started', { itemId: turn.compactionItemId as never, itemKind: 'context_compaction', status: 'in_progress',
          details: { trigger: 'unknown' } } as AgentItemSnapshot);
      } else if (message.compact_result === 'failed' && turn.compactionItemId && outputs.isOpen(turn.compactionItemId)) {
        outputs.item('item.completed', { itemId: turn.compactionItemId as never, itemKind: 'context_compaction', status: 'failed',
          details: { trigger: 'unknown' } } as AgentItemSnapshot);
        turn.compactionItemId = undefined;
      }
      return;
    case 'compact_boundary': {
      const identity = nativeString(message.uuid);
      if (identity && terminalsOf(context).repeated(`compact:${identity}`, message)) return context.report?.('claude_code_frame_replayed');
      if (turn.dispatched) context.compacted.add(turn.turnId);
      const metadata = nativeRecord(message.compact_metadata);
      const trigger = metadata.trigger === 'manual' ? 'manual' : metadata.trigger === 'auto' ? 'automatic' : 'unknown';
      // A changed boundary under an identity already completed is a piece of its own.
      const base = turn.compactionItemId ?? `claude-compaction:${turn.ordinal}:${identity ?? 'boundary'}`;
      let itemId = base;
      for (let start = 2; !turn.compactionItemId && outputs.wasCompleted(itemId); start += 1) itemId = claudeCodePieceId(base, start);
      turn.compactionItemId = undefined;
      const before = nativeCount(metadata.pre_tokens);
      const after = nativeCount(metadata.post_tokens);
      const duration = nativeCount(metadata.duration_ms);
      outputs.item('item.completed', { itemId: itemId as never, itemKind: 'context_compaction', status: 'completed', details: {
        trigger, ...(before === undefined ? {} : { beforeTokens: before }), ...(after === undefined ? {} : { afterTokens: after }),
        ...(duration === undefined || duration > 3_600_000 ? {} : { durationMs: duration }),
      } } as AgentItemSnapshot);
      return;
    }
    case 'api_retry': {
      const attempt = nativeCount(message.attempt);
      const maximum = nativeCount(message.max_retries);
      const delayMs = nativeCount(message.retry_delay_ms);
      const error = isUsageLimitRetry(message.usage_limit)
        ? claudeCodeError('claude_code_usage_limit_retry', 'Claude Code is waiting to retry after a usage limit.', 'rate_limited', { kind: 'retry' })
        : claudeCodeError('claude_code_api_retry', 'Claude Code is retrying a model request.', 'transport', { kind: 'retry' });
      outputs.event({ type: 'runtime.retrying', payload: {
        owner: 'provider', error,
        ...(attempt ? { attempt } : {}),
        ...(maximum && maximum >= (attempt ?? 0) ? { maxAttempts: maximum } : {}),
        ...(delayMs !== undefined ? { delayMs } : {}),
      } });
      return;
    }
    case 'hook_started':
    case 'hook_progress':
    case 'hook_response':
      return routeHook(context, turn, scope, message);
    case 'task_notification':
      deliverBackgroundToolResult(context, turn, scope, message);
      return completeBackgroundCommand(context, scope, message);
    case 'local_command_output': {
      const content = nativeString(message.content);
      const text = content === undefined ? undefined : displayStreamText(claudeCodeWholeStreamText(content), 'delta');
      const itemId = `claude-local:${nativeString(message.uuid) ?? String(turn.tools.size)}`;
      outputs.item('item.started', { itemId: itemId as never, itemKind: 'assistant_message', status: 'in_progress' });
      if (text) outputs.delta(itemId, 'assistant_text', text);
      outputs.item('item.completed', { itemId: itemId as never, itemKind: 'assistant_message', status: 'completed' });
      return;
    }
    default:
      return;
  }
}

/**
 * A backgrounded MCP tool's real result, which Claude delivers in its task's notification (its tool_result was a placeholder): the
 * resource links it returned are published under the originating call, as a result of its own.
 */
function deliverBackgroundToolResult(context: ClaudeCodeRouterContext, turn: ClaudeCodeTurnState, scope: ClaudeCodeScope, message: NativeRecord): void {
  const id = nativeString(message.tool_use_id);
  const parts: string[] = [];
  for (const link of nativeArray(message.resource_links ?? message.resourceLinks).map(nativeRecord)) {
    const name = nativeString(link.name);
    const uri = nativeString(link.uri);
    if (!name && !uri && (name === undefined || uri === undefined)) continue;
    if (parts.length) parts.push('\n');
    if (name !== undefined) parts.push(name);
    if (name !== undefined && uri !== undefined) parts.push(': ');
    if (uri !== undefined) parts.push(uri);
  }
  if (!id || !parts.length) return;
  completeClaudeCodeTool(context, turn, scope, { type: 'tool_result', tool_use_id: id, content: parts },
    { resourceLinks: message.resource_links ?? message.resourceLinks }, nativeString(message.uuid));
}

/** A background Bash call Claude finished: completed only with a status Claude documents. */
function completeBackgroundCommand(context: ClaudeCodeRouterContext, scope: ClaudeCodeScope, message: NativeRecord): void {
  const taskId = nativeString(message.task_id);
  const command = taskId ? context.backgroundCommands.get(taskId) : undefined;
  const status = claudeCodeItemOutcome(claudeCodeReportedOutcome(message.status, TASK_OUTCOMES));
  if (!taskId || !command || !status) return;
  context.backgroundCommands.delete(taskId);
  scope.outputs.item('item.completed', claudeCodeToolSnapshot({
    itemId: `claude-task:${taskId}`, toolUse: command, mcpServers: context.state.mcpServers, cwd: context.cwd, status,
  }));
}

/** Each open hook's output stream (`unknown`: the protocol has no hook stream kind), settled at its outcome or the turn's teardown. */
const hookStreams = new WeakMap<ClaudeCodeTurnState, Map<string, ReturnType<typeof claudeCodeCumulativeOutputStream>>>();

export function settleClaudeCodeHookStreams(turn: ClaudeCodeTurnState): void {
  for (const stream of hookStreams.get(turn)?.values() ?? []) stream.settle();
  hookStreams.delete(turn);
}

function hookStream(turn: ClaudeCodeTurnState, scope: ClaudeCodeScope, itemId: string) {
  const streams = hookStreams.get(turn) ?? new Map<string, ReturnType<typeof claudeCodeCumulativeOutputStream>>();
  hookStreams.set(turn, streams);
  let stream = streams.get(itemId);
  if (!stream) {
    stream = claudeCodeCumulativeOutputStream(scope, itemId, 'unknown');
    streams.set(itemId, stream);
  }
  return stream;
}

/** Each hook's pieces in a turn: how many it opened, and the digest of the response that completed the latest. */
const hookPieces = new WeakMap<ClaudeCodeTurnState, Map<string, { starts: number; seen: string; prefix: string; response?: string }>>();

function routeHook(context: ClaudeCodeRouterContext, turn: ClaudeCodeTurnState, scope: ClaudeCodeScope, message: NativeRecord): void {
  const hookId = nativeString(message.hook_id);
  if (!hookId) return;
  let pieces = hookPieces.get(turn);
  if (!pieces) hookPieces.set(turn, pieces = new Map());
  const piece = pieces.get(hookId) ?? { starts: 1, seen: '', prefix: '' };
  pieces.set(hookId, piece);
  let itemId = claudeCodePieceId(`claude-hook:${hookId}`, piece.starts);
  // An identical repeat of the response that completed the latest piece is dropped. A repeated start, or anything else once the latest
  // piece completed, opens a separate piece.
  const completed = scope.outputs.wasCompleted(itemId);
  if (message.subtype === 'hook_response' && completed && piece.response === claudeCodeEventDigest(message)) {
    return context.report?.('claude_code_frame_replayed');
  }
  if (completed || (message.subtype === 'hook_started' && scope.outputs.isOpen(itemId))) {
    piece.prefix = completed && message.subtype !== 'hook_started' ? piece.seen : '';
    if (message.subtype === 'hook_started') piece.seen = '';
    piece.starts += 1;
    piece.response = undefined;
    itemId = claudeCodePieceId(`claude-hook:${hookId}`, piece.starts);
  }
  const name = nativeString(message.hook_name) ?? nativeString(message.hook_event) ?? 'hook';
  const toolName = displayText(name, 'toolName');
  const base = { itemId: itemId as never, itemKind: 'dynamic_tool_call' as const, title: displayTextOr(name, 'title', 'Claude Code hook') };
  if (message.subtype === 'hook_started' && !scope.outputs.isOpen(itemId)) {
    scope.outputs.item('item.started', { ...base, status: 'in_progress', ...(toolName ? { details: { toolName } } : {}) });
    return;
  }
  const output = nativeString(message.output) ?? nativeString(message.stdout);
  // Claude's hook snapshots are cumulative. A piece opened after completion owns only the extension.
  const extension = output && piece.prefix.startsWith(output) ? '' : output?.startsWith(piece.prefix) ? output.slice(piece.prefix.length) : output;
  if (output && (!piece.seen.startsWith(output) || message.subtype === 'hook_started')) piece.seen = output;
  if (message.subtype === 'hook_progress') {
    // Claude's output so far, live; the response replaces it with the final output.
    const progress = displayText(output, 'actionSummary');
    if (extension && !scope.outputs.isOpen(itemId)) scope.outputs.item('item.started', { ...base, status: 'in_progress' });
    if (extension) hookStream(turn, scope, itemId).report(extension);
    if (progress && scope.outputs.isOpen(itemId)) {
      scope.outputs.item('item.updated', { ...base, status: 'in_progress', details: { ...(toolName ? { toolName } : {}), actionSummary: progress } });
    }
    return;
  }
  if (message.subtype !== 'hook_response') return;
  const status = claudeCodeItemOutcome(claudeCodeReportedOutcome(message.outcome, HOOK_OUTCOMES));
  const summary = displayText(output, 'actionSummary');
  const details = { ...(toolName ? { toolName } : {}), ...(summary ? { actionSummary: summary } : {}) };
  if (output) {
    if (!scope.outputs.isOpen(itemId)) scope.outputs.item('item.started', { ...base, status: 'in_progress', ...(toolName ? { details: { toolName } } : {}) });
    if (extension) hookStream(turn, scope, itemId).report(extension);
  }
  if (status) {
    hookStream(turn, scope, itemId).settle();
    hookStreams.get(turn)?.delete(itemId);
    piece.response = claudeCodeEventDigest(message);
    scope.outputs.item('item.completed', { ...base, status, details: { ...details, success: status === 'completed' } });
    return;
  }
  // An outcome Claude does not document settles nothing, but Claude's output still reaches the application.
  if (summary) scope.outputs.item(scope.outputs.isOpen(itemId) ? 'item.updated' : 'item.started', { ...base, status: 'in_progress', details });
}
