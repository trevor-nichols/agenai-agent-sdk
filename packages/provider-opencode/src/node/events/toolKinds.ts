// ------------------------------------------------------------------------------------------------
//                toolKinds.ts - OpenCode native tool names as canonical item kinds and details
// ------------------------------------------------------------------------------------------------

import { AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, type AgentContentStreamKind, type AgentItemId, type AgentItemSnapshot, type AgentItemStatus } from '@agen-ai/agent-protocol';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeMirror } from '../credentialStream.js';
import type { OpenCodeDisplay } from '../displayText.js';
import type { OpenCodeShellEvidence } from '../eventSessions.js';
import type { OpenCodeDraft } from '../fittedPositions.js';
import type { OpenCodeFittedText } from '../fittedText.js';
import { type OpenCodeNative, type OpenCodeRawText, sliceOpenCodeRaw } from '../raw.js';
import type { OpenCodeRequestChange } from '../requests/displayMark.js';
import { OPENCODE_TOOL_KIND } from '../tolerance.js';
import { openCodeDisplayPath, openCodeFileChanges, openCodePreviewEffect, openCodeInputText as inputText, type OpenCodeFileEvidence } from './fileChanges.js';
import type { OpenCodeEvent } from './stream.js';
import { openCodeToolDetails, openCodeToolStream } from './toolEvidence.js';
import { nativeRecord, openCodeOutput, openCodeProviderRefs, type OpenCodeToolState, type OpenCodeTurnContext } from './types.js';

const SUMMARY_MAX = AGENT_PROTOCOL_SUMMARY_MAX_LENGTH;
const NAME_MAX = 160;
const TITLE_MAX = 200;

export type OpenCodeToolKind =
  | 'command_execution' | 'file_change' | 'web_search' | 'mcp_tool_call' | 'collaboration_tool_call' | 'dynamic_tool_call';

/** OpenCode's own names for its built-in non-shell, non-edit tools. */
const NATIVE_TITLES: ReadonlyMap<string, string> = new Map(Object.entries({
  read: 'Read', glob: 'Glob', grep: 'Grep', list: 'List', question: 'Question', todowrite: 'Todo list',
  todoread: 'Todo list', skill: 'Skill', execute: 'Code Mode', experimental_image_generate: 'Image generation',
}));

const TITLES: Readonly<Record<OpenCodeToolKind, string>> = Object.freeze({
  command_execution: 'Shell command', file_change: 'File change', web_search: 'Web request',
  mcp_tool_call: 'MCP tool', collaboration_tool_call: 'Subagent', dynamic_tool_call: 'OpenCode tool',
});

/** OpenCode names an MCP tool `<server>_<tool>`, with unsupported characters in both names turned into `_`. */
function mcpToolName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/gu, '_');
}

/**
 * The MCP registry decides first: a tool whose name begins with a connected server's OpenCode name and `_`
 * is that server's, whatever its tool name says. The longest server name wins; anything else is native.
 */
/** A call's kind and names, read once when its item is first published: an item's kind never changes after that. */
export type OpenCodeToolClassification = Readonly<{
  kind: OpenCodeToolKind;
  serverName?: OpenCodeRawText;
  toolName: OpenCodeRawText;
}>;

export function classifyOpenCodeTool(name: OpenCodeRawText, mcpServers: readonly OpenCodeRawText[]): OpenCodeToolClassification {
  let server: OpenCodeRawText | undefined;
  for (const candidate of mcpServers) {
    const prefix = `${mcpToolName(candidate)}_`;
    if (name.length > prefix.length && name.startsWith(prefix) && (server === undefined || candidate.length > server.length)) {
      server = candidate;
    }
  }
  if (server !== undefined) return { kind: 'mcp_tool_call', serverName: server, toolName: sliceOpenCodeRaw(name, mcpToolName(server).length + 1) };
  return { kind: OPENCODE_TOOL_KIND.read(name), toolName: name };
}

/** The canonical snapshot of one OpenCode tool call at its current status. */
export function openCodeToolSnapshot(input: OpenCodeFileEvidence & {
  readonly itemId: AgentItemId;
  readonly mcpServers: readonly OpenCodeRawText[];
  /** The call's classification as first published; without one, the catalog OpenCode reports now decides it. */
  readonly classification?: OpenCodeToolClassification;
  readonly status: AgentItemStatus;
  /** OpenCode reported the call's end; any other status is the turn's, not the tool's own outcome. */
  readonly ended?: boolean;
  /** The shell OpenCode ran a command in: its `cwd` (`shell.created`) and its `exit` (`shell.exited`). */
  readonly shell?: OpenCodeShellEvidence;
}): OpenCodeDraft<AgentItemSnapshot> {
  const tool = input.classification ?? classifyOpenCodeTool(input.name, input.mcpServers);
  const text = (value: OpenCodeNative | undefined, maximum: number, field: string) => input.display.text(value, maximum, field);
  /**
   * Native input the call's stream may also carry, in the order its approval preview shows it: with a stream, the field
   * mirrors what the stream published for it, a derived field.
   */
  const summary = (field: string, ...values: readonly (OpenCodeRawText | undefined)[]) => {
    const present = values.filter((value): value is OpenCodeRawText => value !== undefined);
    if (present.length === 0) return undefined;
    const view = input.mirror?.(present);
    return view && 'published' in view ? input.display.derived(view.published, SUMMARY_MAX, field)
      : input.display.text(present.at(-1), SUMMARY_MAX, field, undefined, view?.render);
  };
  const toolName = text(tool.toolName, NAME_MAX, 'tool.name');
  const title = tool.kind !== 'dynamic_tool_call' ? TITLES[tool.kind]
    : NATIVE_TITLES.get(input.name) ?? text(tool.toolName, TITLE_MAX, 'tool.title') ?? TITLES[tool.kind];
  const common = { itemId: input.itemId, status: input.status, title };
  const done = input.ended === true && (input.status === 'completed' || input.status === 'failed');
  switch (tool.kind) {
    case 'command_execution': {
      const command = summary('tool.command', inputText(input.input, 'command', 'cmd') ?? input.shell?.command);
      const workingPath = openCodeDisplayPath(input.shell?.cwd ?? inputText(input.input, 'workdir', 'cwd'), input.workspace, input.display);
      // The call's own result first, as its outcome reads it; the shell's exit where the result names none.
      const exit = [input.toolMetadata?.exit, input.shell?.exit].find((value) => typeof value === 'number' && Number.isSafeInteger(value));
      const exitCode = typeof exit === 'number' ? exit : undefined;
      const details = { ...(command ? { commandSummary: command } : {}), ...(workingPath ? { workingPath } : {}),
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(input.shell?.durationMs === undefined ? {} : { durationMs: input.shell.durationMs }) };
      return { ...common, itemKind: 'command_execution', ...(Object.keys(details).length
        ? { details: { ...details, ...(input.toolMetadata?.truncated === true ? { truncated: true as const } : {}) } } : {}) };
    }
    case 'file_change': {
      const { changes, truncated } = openCodeFileChanges({ ...input });
      return { ...common, itemKind: 'file_change', ...(changes.length ? { details: { changes, ...(truncated ? { truncated: true as const } : {}) } } : {}) };
    }
    case 'web_search': {
      const query = summary('tool.query', inputText(input.input, 'query', 'url') ?? inputText(input.toolMetadata, 'query', 'url'));
      return { ...common, itemKind: 'web_search', ...(query ? { details: { querySummary: query } } : {}) };
    }
    case 'mcp_tool_call': {
      const serverName = text(tool.serverName, NAME_MAX, 'tool.server');
      return { ...common, itemKind: 'mcp_tool_call', ...(serverName || toolName
        ? { details: { ...(serverName ? { serverName } : {}), ...(toolName ? { toolName } : {}) } } : {}) };
    }
    case 'collaboration_tool_call': {
      const description = inputText(input.input, 'description');
      const action = description === undefined ? summary('tool.action', inputText(input.input, 'agent'))
        : summary('tool.action', inputText(input.input, 'agent', 'subagent_type'), description);
      const details = { ...(toolName ? { toolName } : {}), ...(action ? { actionSummary: action } : {}) };
      return { ...common, itemKind: 'collaboration_tool_call', ...(Object.keys(details).length ? { details } : {}) };
    }
    default: {
      // Every input any kind's details read, then the files OpenCode's result names, so an unknown name keeps them.
      const typed = inputText(input.input, 'path', 'filePath', 'file', 'pattern', 'query', 'url', 'command', 'cmd', 'description', 'agent', 'name', 'id');
      const action = typed === undefined ? openCodeFileChanges({ ...input }).changes[0]?.path : summary('tool.action', typed);
      // A tool name that may not be shown and no action leaves no details: success alone is not a detail.
      if (!toolName && !action) return { ...common, itemKind: 'dynamic_tool_call' };
      const details = { ...(toolName ? { toolName } : {}), ...(action ? { actionSummary: action } : {}),
        ...(done ? { success: input.status === 'completed' } : {}) };
      return { ...common, itemKind: 'dynamic_tool_call', details };
    }
  }
}

/** The values the TUI permission view reads beyond the action and resource list. */
function openCodePermissionDetails(action: string, input: OpenCodeFileEvidence['input'],
  metadata: OpenCodeFileEvidence['toolMetadata']): readonly (readonly [string, unknown])[] {
  const path = inputText(input, 'path', 'filePath', 'filepath');
  switch (action) {
    case 'edit':
    case 'read':
    case 'list':
      return [['input.path', path]];
    case 'glob':
    case 'grep':
      return [['input.pattern', input?.pattern]];
    case 'shell':
    case 'bash':
      return [['input.command', input?.command]];
    case 'subagent':
    case 'task':
      return [[inputText(input, 'agent') ? 'input.agent' : 'input.subagent_type', inputText(input, 'agent', 'subagent_type')],
        ['input.description', input?.description]];
    case 'webfetch':
      return [[inputText(input, 'url') ? 'input.url' : 'metadata.url', inputText(input, 'url') ?? metadata?.url]];
    case 'websearch':
      return [[inputText(input, 'query') ? 'input.query' : 'metadata.query', inputText(input, 'query') ?? metadata?.query], ['metadata.provider', metadata?.provider]];
    case 'lsp':
      return [['input.operation', input?.operation], ['input.path', path], ['input.line/character',
        typeof input?.line === 'number' && typeof input.character === 'number' ? `${input.line}:${input.character}` : undefined]];
    case 'external_directory':
      return [[inputText(metadata, 'parentDir') ? 'metadata.parentDir' : 'metadata.filepath', inputText(metadata, 'parentDir', 'filepath')]];
    case 'doom_loop':
      return [['action', 'This keeps the session running despite repeated failures.']];
    default:
      return [];
  }
}

/** Tool text has no dedicated stream except for commands and file diffs. */
function openCodeToolText(input: { readonly context: OpenCodeTurnContext; readonly occurredAt: string },
  tool: OpenCodeToolState, reference: string, chunks: readonly OpenCodeFittedText[], streamKind: AgentContentStreamKind,
  native?: OpenCodeEvent): readonly AgentProviderOutput[] {
  return chunks.map((delta) => openCodeOutput(input.context, input.occurredAt, {
    type: 'content.delta', providerRefs: openCodeProviderRefs(input.context, reference),
    payload: { itemId: tool.itemId, streamKind, delta },
  }, native));
}

/** One whole native value on a call's public stream (D56); an approval's preview is remembered for the fields mirroring it. */
function openCodeStreamValue(context: OpenCodeTurnContext, tool: OpenCodeToolState, streamKind: AgentContentStreamKind, value: string,
  mirrored = false): OpenCodeFittedText {
  return context.display.credentials.value(openCodeToolStream(tool, streamKind), value, mirrored);
}

/**
 * What the call's `unknown` stream shows for the last of `values`, the input its approval previews in this order: a
 * snapshot field that mirrors one (a command, a URL, a description) shows the same, and until the stream has published
 * it, with every run still pending in it replaced.
 */
export function openCodeMirroredText(display: OpenCodeDisplay, tool: OpenCodeToolState, values: readonly string[]): OpenCodeMirror {
  return display.credentials.mirror(openCodeToolStream(tool, 'unknown'), values);
}

/** Each of the call's streams settled at its item's end: what they still held, published before the item completes. */
export function openCodeToolStreamsEnd(input: { readonly context: OpenCodeTurnContext; readonly occurredAt: string },
  tool: OpenCodeToolState, reference: string, native?: OpenCodeEvent): readonly AgentProviderOutput[] {
  const { display } = input.context;
  return [...openCodeToolDetails(tool).streams].flatMap(([streamKind, stream]) => {
    const field = streamKind === 'command_output' ? 'content.command' : streamKind === 'file_change_output' ? 'content.file_change' : 'content.tool';
    return openCodeToolText(input, tool, reference, display.chunks(display.credentials.end(stream), field), streamKind, native);
  });
}

const texts = (content: unknown) => (Array.isArray(content) ? content.map((part) => nativeRecord(part)?.text) : [])
  .filter((value): value is OpenCodeRawText => typeof value === 'string');

/** Whether a result OpenCode sent again is one the earlier result extends: an older snapshot of the call's output. */
export function openCodeToolResultBehind(earlier: unknown, later: unknown): boolean {
  const [before, after] = [texts(earlier), texts(later)];
  return after.join('').length < before.join('').length && after.length <= before.length
    && after.every((part, at) => (at < after.length - 1 ? before[at] === part : before[at]!.startsWith(part)));
}

/** A result's text parts, or its error's message, on the call's output stream, each part a native value of its own. */
export function openCodeToolResultText(input: { readonly context: OpenCodeTurnContext; readonly occurredAt: string },
  tool: OpenCodeToolState, reference: string, command: boolean, native: OpenCodeEvent, earlier?: unknown): readonly AgentProviderOutput[] {
  const { display } = input.context;
  const field = command ? 'content.command' : 'content.tool';
  const streamKind = command ? 'command_output' : 'unknown';
  const text = Array.isArray(native.data.content) ? texts(native.data.content)
    : [nativeRecord(native.data.error)?.message].filter((value): value is OpenCodeRawText => typeof value === 'string');
  // A result sent again that extends the earlier one publishes only what it adds: never what that one published.
  const before = texts(earlier);
  const extends_ = before.length > 0 && before.length <= text.length
    && before.every((part, at) => (at < before.length - 1 ? text[at] === part : text[at]!.startsWith(part)));
  const fresh = extends_ ? [text[before.length - 1]!.slice(before.at(-1)!.length), ...text.slice(before.length)].filter(Boolean) : text;
  const chunks = fresh.flatMap((part) => display.chunks(openCodeStreamValue(input.context, tool, streamKind, part), field));
  return openCodeToolText(input, tool, reference, chunks, streamKind, native);
}

export function openCodePermissionText(input: { readonly context: OpenCodeTurnContext; readonly occurredAt: string },
  tool: OpenCodeToolState, reference: string, action: string, resources: readonly unknown[], toolMetadata: OpenCodeFileEvidence['toolMetadata'],
  event: OpenCodeEvent, changes: OpenCodeRequestChange[]): readonly AgentProviderOutput[] {
  const chunks = openCodePermissionDetails(action, tool.input, toolMetadata).flatMap(([field, value]) => {
    if (typeof value !== 'string' || resources.includes(value)) return [];
    const guarded = openCodeStreamValue(input.context, tool, 'unknown', value, true);
    const text = input.context.display.chunks(guarded, `permission.context.${field}`);
    const effect = openCodePreviewEffect(input.context.display, guarded, text);
    if (effect !== 'unchanged') changes.push({ part: field, change: effect });
    return text;
  });
  return openCodeToolText(input, tool, reference, chunks, 'unknown', event);
}
