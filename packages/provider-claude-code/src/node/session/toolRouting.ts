// ------------------------------------------------------------------------------------------------
//                toolRouting.ts - Claude Code tool calls as items, in the main thread or a subagent's scope
// ------------------------------------------------------------------------------------------------
// A scope is where outputs go: the turn's own queue, or an attributed view for one of Claude's subagents
// (checklist 4). Tool ids are unique across the session, so every scope shares the turn's tool map and a
// subagent's prompt finds its own tool item as its subject. Each tool has one live text stream.
// A file tool's proposal precedes its approval, and an unchanged native diff does not repeat it.

import { AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, safeParseAgentProviderRefs, type AgentContentStreamKind, type AgentProviderRefs } from '@agen-ai/agent-protocol';

import {
  CLAUDE_CODE_IDENTIFIER_REFUSED, claudeCodeCredentialText, claudeCodeCredentialStream, claudeCodeOptionalId, claudeCodeStreamEntries, type ClaudeCodeStreamText,
} from '../credentials.js';
import { claudeCodeJoinFitted, fitClaudeCodePublished } from '../fit.js';
import { displayDerivedText, displayStreamText } from '../displayText.js';
import type { ClaudeCodeContentMapper } from '../mapping/content.js';
import { claudeCodeFileDiff, claudeCodeProposedFileDiff, claudeCodeRenderedText, type ClaudeCodeRendering } from '../mapping/fileDiffs.js';
import { claudeCodeItemOutcome } from '../mapping/outcome.js';
import { claudeCodePlanSteps } from '../mapping/plans.js';
import {
  CLAUDE_CODE_PLAN_TOOLS, claudeCodeBackgroundTaskId,
  claudeCodeToolDisplayAltered, claudeCodeToolResultParts, claudeCodeToolSnapshot, classifyClaudeCodeTool, type ClaudeCodeToolUse,
} from '../mapping/tools.js';
import { nativeRecord, nativeString, type NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeOutputSink } from '../turn/publication.js';
import { claudeCodeEventDigest, claudeCodePieceId } from '../mapping/repeats.js';
import type { ClaudeCodeRouterContext } from './router.js';
import type { ClaudeCodeTurnState } from './turn.js';

export interface ClaudeCodeScope {
  readonly outputs: ClaudeCodeOutputSink;
  readonly content: ClaudeCodeContentMapper;
  /** A subagent's scope: its plan is its own and never replaces the parent turn's plan. */
  readonly child: boolean;
}

type TurnTool = NonNullable<ReturnType<ClaudeCodeTurnState['tools']['get']>>;
const toolOutputs = new WeakMap<TurnTool, {
  readonly stream: ReturnType<typeof claudeCodeToolOutputStream>;
  proposal?: ClaudeCodeRendering;
  result?: unknown;
}>();


/** Claude's own tool-use id, verbatim (kept across the item's updates by the queue); left out when it equals a protected value. */
function nativeToolRefs(toolUseId: string, outputs: ClaudeCodeScope['outputs']): AgentProviderRefs | undefined {
  const itemId = claudeCodeOptionalId(toolUseId);
  if (itemId === undefined) return void outputs.event(CLAUDE_CODE_IDENTIFIER_REFUSED);
  const refs = { itemId };
  return safeParseAgentProviderRefs(refs).success ? refs as AgentProviderRefs : undefined;
}

/** Text an item's public stream resolved, published on its output stream. */
const streamPublisher = (scope: ClaudeCodeScope, itemId: string, streamKind: AgentContentStreamKind) => (resolved: ClaudeCodeStreamText) => {
  const text = displayStreamText(resolved, 'tool.output');
  if (text) scope.outputs.delta(itemId, streamKind, text);
};

export function claudeCodeToolOutputStream(scope: ClaudeCodeScope, itemId: string, streamKind: AgentContentStreamKind) {
  const stream = claudeCodeCredentialStream();
  const publish = streamPublisher(scope, itemId, streamKind);
  let offset = 0;
  let ordinal = 0;
  return {
    append(part: string) {
      const source = `part:${ordinal++}`;
      publish(stream.push(source, offset, part));
      publish(stream.end(source));
      offset += part.length;
    },
    /** A rendering's native values and provider text, each its own value, all ended with the rendering. */
    render(rendering: ClaudeCodeRendering) {
      const entries = claudeCodeStreamEntries(rendering, offset, `part:${ordinal++}:`);
      publish(stream.write(entries));
      publish(stream.end(...entries.map((entry) => entry.id)));
      offset += claudeCodeRenderedText(rendering).length;
    },
    settle() {
      publish(stream.settle());
    },
  };
}

/** Output Claude reports whole so far in each frame (a hook's progress, then its response): each frame one native value. */
export function claudeCodeCumulativeOutputStream(scope: ClaudeCodeScope, itemId: string, streamKind: AgentContentStreamKind) {
  const stream = claudeCodeCredentialStream();
  const publish = streamPublisher(scope, itemId, streamKind);
  let seen = '';
  let ordinal = 0;
  return {
    /** Published where it extends the output so far; a frame that rewrites earlier output stays in the item's summary only. */
    report(text: string) {
      if (text.length <= seen.length || !text.startsWith(seen)) return;
      const source = `frame:${ordinal++}`;
      publish(stream.push(source, 0, text));
      publish(stream.end(source));
      seen = text;
    },
    settle() {
      publish(stream.settle());
    },
  };
}

/**
 * Each tool call Claude is still streaming, by its stream block: its call ID and the input JSON received so far. Kept per thread by its
 * outputs, the one object that thread keeps for the turn (the router makes a scope for each frame).
 */
const streamingTools = new WeakMap<ClaudeCodeScope['outputs'], Map<string, { id: string; json: string }>>();

/** The longest prefix of streamed input JSON that parses, closed as it stands: the input received so far. */
function inputSoFar(json: string): NativeRecord | undefined {
  for (const closing of ['', '}', '"}', '"]}', ']}', '}}', '"}}']) {
    try {
      const parsed: unknown = JSON.parse(json + closing);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as NativeRecord;
    } catch { /* Not closed by this ending. */ }
  }
  return undefined;
}

/**
 * A tool call as Claude streams it: its item opens at the block's start, and its input grows with each `input_json_delta`, so a cut
 * before the full assistant frame still finds the item, with the input received by then.
 */
export function streamClaudeCodeTool(context: ClaudeCodeRouterContext, turn: ClaudeCodeTurnState, scope: ClaudeCodeScope, event: NativeRecord): void {
  let blocks = streamingTools.get(scope.outputs);
  if (!blocks) streamingTools.set(scope.outputs, blocks = new Map());
  const key = String(event.index);
  if (event.type === 'message_start') return blocks.clear();
  if (event.type === 'content_block_start') {
    const block = nativeRecord(event.content_block);
    if (block.type !== 'tool_use') return;
    const id = nativeString(block.id);
    if (!id) return;
    blocks.set(key, { id, json: '' });
    startClaudeCodeTool(context, turn, scope, { ...block, input: nativeRecord(block.input), streamed: true });
    return;
  }
  const streaming = blocks.get(key);
  const delta = nativeRecord(event.delta);
  if (event.type !== 'content_block_delta' || !streaming || delta.type !== 'input_json_delta' || typeof delta.partial_json !== 'string') return;
  streaming.json += delta.partial_json;
  const tool = turn.tools.get(streaming.id);
  const input = inputSoFar(streaming.json);
  if (!tool || !input || !scope.outputs.isOpen(tool.itemId)) return;
  updateClaudeCodeTool(context, scope, tool, input);
}

/** A tool item's input grown: its snapshot again, and the display fields a policy altered in it added to those a request names. */
function updateClaudeCodeTool(context: ClaudeCodeRouterContext, scope: ClaudeCodeScope, tool: TurnTool, input: NativeRecord): void {
  tool.toolUse = { ...tool.toolUse, input };
  const snapshot = claudeCodeToolSnapshot({
    itemId: tool.itemId, toolUse: tool.toolUse, mcpServers: context.state.mcpServers, cwd: context.cwd, status: 'in_progress',
  });
  // The mutable summary can grow with the JSON string. The append-only diff is rendered once, at the full frame or cut.
  if (!tool.whole && tool.toolUse.name === 'Edit' && typeof input.old_string === 'string') {
    const parts = claudeCodeJoinFitted(claudeCodeCredentialText(nativeString(input.file_path) ?? ''), '\n-', claudeCodeCredentialText(input.old_string),
      ...(typeof input.new_string === 'string' ? ['\n+', claudeCodeCredentialText(input.new_string)] : []));
    const shown = displayDerivedText(parts, 'actionSummary');
    const summary = shown && fitClaudeCodePublished(shown.parts, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, 'both').fitted;
    scope.outputs.item('item.updated', summary?.text ? { ...snapshot, summary } : snapshot);
  } else {
    scope.outputs.item('item.updated', snapshot);
  }
  tool.displayAltered = [...new Set([...(tool.displayAltered ?? []), ...claudeCodeToolDisplayAltered(tool.toolUse)])];
}

export function startClaudeCodeTool(context: ClaudeCodeRouterContext, turn: ClaudeCodeTurnState, scope: ClaudeCodeScope, block: NativeRecord): void {
  const id = nativeString(block.id);
  const name = nativeString(block.name);
  if (!id || !name) return;
  const started = turn.tools.get(id);
  if (started && block.streamed === true) {
    // A repeated start opens a separate piece: the earlier settles what it holds and stays as Claude left it.
    started.settleText?.();
    const call = callsOf(context).get(id)!;
    call.starts += 1;
    openClaudeCodeTool(context, turn, scope, { id, name, input: nativeRecord(block.input) }, false, 1, call.starts).whole = false;
    context.onToolStarted();
    return;
  }
  if (started) {
    const receivedWhole = !started.whole;
    // Opened as Claude streamed it: the assistant frame brings the whole input, and with it a file tool's proposal.
    started.whole = true;
    if (Object.keys(nativeRecord(block.input)).length > 0 && scope.outputs.isOpen(started.itemId)) {
      updateClaudeCodeTool(context, scope, started, nativeRecord(block.input));
      proposeFile(context, started);
      if (receivedWhole) publishPlan(context, scope, started.toolUse);
    }
    return;
  }
  const toolUse: ClaudeCodeToolUse = { id, name, input: nativeRecord(block.input) };
  const opened = openClaudeCodeTool(context, turn, scope, toolUse, false);
  opened.whole = block.streamed !== true;
  if (opened.whole) proposeFile(context, opened);
  if (opened.whole) publishPlan(context, scope, toolUse);
  context.onToolStarted();
}

function publishPlan(context: ClaudeCodeRouterContext, scope: ClaudeCodeScope, toolUse: ClaudeCodeToolUse): void {
  if (CLAUDE_CODE_PLAN_TOOLS.has(toolUse.name) && !scope.child) {
    const steps = claudeCodePlanSteps(context.planTasks, toolUse.name, toolUse.input);
    if (steps) scope.outputs.event({ type: 'turn.plan.updated', payload: { steps } });
  }
}

/**
 * Each call Claude made in this session: every result published for it (by its exact native form, what a later result or a resend is
 * judged by), how many later results and how many starts it had.
 */
const knownCalls = new WeakMap<ClaudeCodeRouterContext, Map<string, { toolUse: ClaudeCodeToolUse; results: Set<string>; later: number; starts: number }>>();
const callsOf = (context: ClaudeCodeRouterContext) => {
  let calls = knownCalls.get(context);
  if (!calls) knownCalls.set(context, calls = new Map());
  return calls;
};

/** A file tool's proposal, once its whole input is known: it precedes the tool's approval, which waits for that input. */
function proposeFile(context: ClaudeCodeRouterContext, tool: TurnTool): void {
  const output = toolOutputs.get(tool);
  const proposal = output && !output.proposal && classifyClaudeCodeTool(tool.toolUse.name) === 'file'
    ? claudeCodeProposedFileDiff(tool.toolUse, context.cwd) : undefined;
  if (!output || !proposal) return;
  output.proposal = proposal;
  output.stream.render(proposal);
}

/** A tool item; `late`, a result of its own for a call whose item closed (the `later`th in this turn); `start`, the call's `start`th start. */
function openClaudeCodeTool(context: ClaudeCodeRouterContext, turn: ClaudeCodeTurnState, scope: ClaudeCodeScope,
  toolUse: ClaudeCodeToolUse, late: boolean, later = 1, start = 1): TurnTool {
  const id = toolUse.id;
  const itemId = `${claudeCodePieceId(`claude-tool:${id}`, start)}${late ? `:result:${turn.ordinal}${later > 1 ? `:${later}` : ''}` : ''}`;
  if (!callsOf(context).has(id)) callsOf(context).set(id, { toolUse, results: new Set(), later: 0, starts: 1 });
  const kind = classifyClaudeCodeTool(toolUse.name);
  const streamKind = kind === 'command' ? 'command_output' : kind === 'file' ? 'file_change_output' : 'unknown';
  const stream = claudeCodeToolOutputStream(scope, itemId, streamKind);
  const snapshot = claudeCodeToolSnapshot({ itemId, toolUse, mcpServers: context.state.mcpServers, cwd: context.cwd, status: 'in_progress' });
  const tool: TurnTool = { itemId, toolUse, settleText: () => { proposeFile(context, tool); stream.settle(); }, displayAltered: claudeCodeToolDisplayAltered(toolUse) };
  toolOutputs.set(tool, { stream });
  turn.tools.set(id, tool);
  scope.outputs.item('item.started', snapshot, nativeToolRefs(id, scope.outputs));
  return tool;
}

export function completeClaudeCodeTool(context: ClaudeCodeRouterContext, turn: ClaudeCodeTurnState, scope: ClaudeCodeScope,
  block: NativeRecord, result: unknown, position?: string): void {
  const identity = claudeCodeEventDigest([position, block.content ?? null, block.is_error ?? null, result ?? null]);
  const id = nativeString(block.tool_use_id);
  if (!id) return;
  const call = callsOf(context).get(id);
  let tool = turn.tools.get(id);
  if (!tool || !scope.outputs.isOpen(tool.itemId)) {
    // A result after the call's item closed (a detached call's real result in a later turn, a background subagent's from an earlier
    // turn's call, a changed resend): nothing Claude delivers is lost. Only an identical repeat (the same native result) is a replay,
    // dropped; any other is published under the native call ID as a result of its own, its own native value, and reported.
    if (!call) return;
    if (call.results.has(identity)) return context.report?.('claude_code_tool_result_replayed');
    call.later += 1;
    tool = openClaudeCodeTool(context, turn, scope, call.toolUse, true, call.later);
    context.report?.('claude_code_tool_result_later');
  }
  const output = toolOutputs.get(tool);
  if (!output) return;
  const kind = classifyClaudeCodeTool(tool.toolUse.name);
  call?.results.add(identity);
  if (kind === 'command') {
    const background = claudeCodeBackgroundTaskId(result);
    if (background) context.backgroundCommands.set(background, tool.toolUse);
  } else if (kind === 'file') {
    const diff = claudeCodeFileDiff(tool.toolUse, result, context.cwd);
    const unchanged = diff !== undefined && output.proposal !== undefined && claudeCodeRenderedText(diff) === claudeCodeRenderedText(output.proposal);
    if (diff !== undefined && (!unchanged || nativeRecord(result).userModified === true)) output.stream.render(diff);
  }
  for (const part of claudeCodeToolResultParts(kind, block, result)) output.stream.append(part);
  if (result !== undefined && result !== null) output.result = result;
  const status = claudeCodeItemOutcome({ reported: true, error: block.is_error, interrupted: nativeRecord(result).interrupted });
  if (status) {
    output.stream.settle();
    tool.settleText = undefined;
  }
  // Unrecognized flags keep the stream and the item's latest details live until further evidence or teardown.
  scope.outputs.item(status ? 'item.completed' : 'item.updated', claudeCodeToolSnapshot({
    itemId: tool.itemId, toolUse: tool.toolUse, mcpServers: context.state.mcpServers, cwd: context.cwd, status: status ?? 'in_progress',
    result: output.result, ...(tool.durationMs === undefined ? {} : { durationMs: tool.durationMs }),
  }));
}

/** Claude's elapsed time for a running tool (`tool_progress`), published live as the item's duration. */
export function progressClaudeCodeTool(context: ClaudeCodeRouterContext, turn: ClaudeCodeTurnState, scope: ClaudeCodeScope, message: NativeRecord): void {
  const id = nativeString(message.tool_use_id);
  const tool = id ? turn.tools.get(id) : undefined;
  const seconds = message.elapsed_time_seconds;
  if (!tool || typeof seconds !== 'number' || seconds < 0 || !scope.outputs.isOpen(tool.itemId)) return;
  const durationMs = Math.round(seconds * 1000);
  if (!Number.isSafeInteger(durationMs)) return;
  tool.durationMs = durationMs;
  scope.outputs.item('item.updated', claudeCodeToolSnapshot({
    itemId: tool.itemId, toolUse: tool.toolUse, mcpServers: context.state.mcpServers, cwd: context.cwd, status: 'in_progress', durationMs: tool.durationMs,
    result: toolOutputs.get(tool)?.result,
  }));
}
