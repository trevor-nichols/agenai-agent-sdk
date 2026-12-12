// ------------------------------------------------------------------------------------------------
//                tools.ts - Claude Code tool calls as canonical items (C2, C3) - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

import { type AgentFileChange, type AgentItemId, type AgentItemSnapshot } from '@agen-ai/agent-protocol';

import { claudeCodeCredentialRange, claudeCodeCredentialText, type ClaudeCodeDraft } from '../credentials.js';
import { claudeCodeDisplayRange, displayText, type ClaudeCodeTextField } from '../displayText.js';
import { claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';
import { nativeArray, nativeRecord, nativeString, type NativeRecord } from '../sdk/contracts.js';

type Snapshot = ClaudeCodeDraft<AgentItemSnapshot>;

export type ClaudeCodeToolClass = 'command' | 'file' | 'web' | 'mcp' | 'collaboration' | 'plan' | 'dynamic';

const FILE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);
const WEB_TOOLS = new Set(['WebFetch', 'WebSearch']);
const COLLABORATION_TOOLS = new Set(['Agent', 'Task']);
export const CLAUDE_CODE_PLAN_TOOLS = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);

export function classifyClaudeCodeTool(name: string): ClaudeCodeToolClass {
  if (name === 'Bash') return 'command';
  if (FILE_TOOLS.has(name)) return 'file';
  if (WEB_TOOLS.has(name)) return 'web';
  if (name.startsWith('mcp__')) return 'mcp';
  if (COLLABORATION_TOOLS.has(name)) return 'collaboration';
  if (CLAUDE_CODE_PLAN_TOOLS.has(name)) return 'plan';
  return 'dynamic';
}

export function claudeCodeMcpParts(name: string, servers: Iterable<string>, provenance?: string): Readonly<{ server: string; tool: string }> {
  const candidates = [...servers, ...(provenance ? [provenance] : [])]
    .filter((server) => name.startsWith(`mcp__${server}__`))
    .sort((left, right) => right.length - left.length);
  const server = candidates[0] ?? name.slice(5).split('__')[0] ?? '';
  return { server, tool: name.slice(5 + server.length + 2) };
}

function inputSummary(name: string, input: NativeRecord): string {
  for (const key of ['description', 'command', 'url', 'query', 'file_path', 'notebook_path', 'pattern', 'prompt', 'skill', 'plan']) {
    const value = nativeString(input[key]);
    if (value) return value;
  }
  return name;
}

export interface ClaudeCodeToolUse {
  readonly id: string;
  readonly name: string;
  readonly input: NativeRecord;
}

type ToolSnapshotInput = {
  readonly itemId: string;
  readonly toolUse: ClaudeCodeToolUse;
  readonly mcpServers: Iterable<string>;
  readonly cwd: string;
  readonly status: 'in_progress' | 'completed' | 'failed' | 'canceled';
  readonly result?: unknown;
  readonly durationMs?: number;
};

function toolDisplay() {
  const altered = new Set<string>();
  return {
    altered,
    text(raw: string | undefined, field: ClaudeCodeTextField): ClaudeCodeFitted | undefined {
      if (raw === undefined) return undefined;
      const shown = displayText(raw, field);
      if (raw !== '' && shown?.text !== claudeCodeCredentialText(raw).text) altered.add(field);
      return shown;
    },
    /** A field cut from one native value between raw positions, settled as part of the whole value. */
    range(value: string, from: number, to: number, field: ClaudeCodeTextField): ClaudeCodeFitted | undefined {
      if (to <= from) return undefined;
      const shown = claudeCodeDisplayRange(value, from, to, field);
      if (shown?.text !== claudeCodeCredentialRange(value, from, to).text) altered.add(field);
      return shown;
    },
  };
}

function toolPresentation(input: ToolSnapshotInput, display: ReturnType<typeof toolDisplay>): Snapshot {
  const { toolUse, status } = input;
  const title = display.text(toolUse.name, 'title') ?? claudeCodeProviderFitted('Claude Code tool');
  const base = { itemId: input.itemId as AgentItemId, status, title };
  const kind = classifyClaudeCodeTool(toolUse.name);
  switch (kind) {
    case 'command': {
      const command = nativeString(toolUse.input.command);
      const exact = command === command?.trim();
      const commandSummary = exact ? display.text(command, 'commandSummary') : undefined;
      const commandTitle = exact ? undefined : display.text(command, 'title');
      if (command && commandSummary === undefined && commandTitle === undefined) {
        display.altered.add('commandSummary');
        display.altered.add('title');
      }
      return { ...base, itemKind: 'command_execution', title: commandTitle ?? title, ...(commandSummary && { details: { commandSummary } }) };
    }
    case 'file':
      return { ...base, itemKind: 'file_change' };
    case 'web': {
      const querySummary = display.text(nativeString(toolUse.input.query) ?? nativeString(toolUse.input.url), 'querySummary');
      const actionSummary = display.text(toolUse.name, 'actionSummary');
      return { ...base, itemKind: 'web_search', ...((querySummary || actionSummary) && { details: {
        ...(querySummary && { querySummary }), ...(actionSummary && { actionSummary }),
      } }) };
    }
    case 'mcp': {
      // Both are cut from Claude's one tool name (`mcp__<server>__<tool>`), so they are settled as parts of that whole value.
      const { server } = claudeCodeMcpParts(toolUse.name, input.mcpServers);
      const serverName = display.range(toolUse.name, 5, 5 + server.length, 'serverName');
      const toolName = display.range(toolUse.name, 5 + server.length + 2, toolUse.name.length, 'toolName');
      return { ...base, itemKind: 'mcp_tool_call', ...((serverName || toolName) && { details: {
        ...(serverName && { serverName }), ...(toolName && { toolName }),
      } }) };
    }
    case 'collaboration':
    default: {
      const itemKind = kind === 'collaboration' ? 'collaboration_tool_call' : 'dynamic_tool_call';
      const toolName = display.text(toolUse.name, 'toolName');
      const actionSummary = display.text(inputSummary(toolUse.name, toolUse.input), 'actionSummary');
      return { ...base, itemKind, ...((toolName || actionSummary) && { details: {
        ...(toolName && { toolName }), ...(actionSummary && { actionSummary }),
      } }) };
    }
  }
}

/** A native call's display fields also belong to its later background-task item. */
const toolPresentations = new WeakMap<ClaudeCodeToolUse, {
  readonly initial: Snapshot;
  readonly display: ReturnType<typeof toolDisplay>;
  readonly paths: Map<string, ClaudeCodeFitted | undefined>;
}>();

export function claudeCodeToolSnapshot(input: ToolSnapshotInput): Snapshot {
  let presentation = toolPresentations.get(input.toolUse);
  if (!presentation) {
    const display = toolDisplay();
    presentation = { initial: toolPresentation(input, display), display, paths: new Map() };
    toolPresentations.set(input.toolUse, presentation);
  }
  const snapshot = { ...presentation.initial, itemId: input.itemId as AgentItemId, status: input.status };
  const duration = input.durationMs === undefined ? {} : { durationMs: input.durationMs };
  switch (snapshot.itemKind) {
    case 'file_change': {
      const raw = resultPath(input.result) ?? inputPath(input.toolUse);
      if (raw === undefined) return snapshot;
      const { paths, display } = presentation;
      if (!paths.has(raw)) {
        // Relative to the workspace from Claude's own path, then published as that path's settled tail (a derived field, D56),
        // so a credential in the workspace's own path never hides the change.
        const relative = claudeCodeRelativePath(raw, input.cwd);
        paths.set(raw, relative !== undefined && raw.endsWith(relative) ? display.range(raw, raw.length - relative.length, raw.length, 'path') : undefined);
      }
      const path = paths.get(raw);
      const changes: readonly ClaudeCodeDraft<AgentFileChange>[] = path ? [{ path, changeKind: claudeCodeChangeKind(input.result) }] : [];
      return changes.length ? { ...snapshot, details: { changes } } : { ...snapshot, summary: display.text(raw, 'actionSummary') };
    }
    case 'command_execution':
      return input.durationMs === undefined ? snapshot : { ...snapshot, details: { ...snapshot.details, ...duration } };
    case 'mcp_tool_call':
      return snapshot.details ? { ...snapshot, details: { ...snapshot.details, ...duration } } : snapshot;
    case 'dynamic_tool_call': {
      const success = input.status === 'completed' ? true : input.status === 'failed' ? false : undefined;
      return snapshot.details ? { ...snapshot, details: { ...snapshot.details, ...duration, ...(success === undefined ? {} : { success }) } } : snapshot;
    }
    default:
      return snapshot;
  }
}

export function claudeCodeToolDisplayAltered(toolUse: ClaudeCodeToolUse): readonly string[] {
  return [...(toolPresentations.get(toolUse)?.display.altered ?? [])];
}

const realRoots = new Map<string, readonly string[]>();

/** A path relative to the workspace (either spelling of its root), or undefined outside it. */
export function claudeCodeRelativePath(shown: string, cwd: string): string | undefined {
  if (!shown || /[\u0000-\u001F\u007F-\u009F]/u.test(shown)) return undefined;
  if (!isAbsolute(shown)) return shown.split(/[\\/]/u).includes('..') ? undefined : shown;
  let roots = realRoots.get(cwd);
  if (!roots) {
    let real = cwd;
    try { real = realpathSync(cwd); } catch { /* A missing workspace keeps its own spelling. */ }
    roots = [...new Set([resolve(cwd), real])];
    if (realRoots.size < 256) realRoots.set(cwd, roots);
  }
  for (const root of roots) {
    const path = relative(root, resolve(shown)) || '.';
    if (!path.split(/[\\/]/u).includes('..') && !isAbsolute(path) && path.length <= 500) return path;
  }
  return undefined;
}

function inputPath(toolUse: ClaudeCodeToolUse): string | undefined {
  return nativeString(toolUse.input.file_path) ?? nativeString(toolUse.input.notebook_path);
}

function resultPath(result: unknown): string | undefined {
  const output = nativeRecord(result);
  return nativeString(output.filePath) ?? nativeString(output.notebook_path) ?? nativeString(output.notebookPath);
}

/**
 * The change kind Claude's own result states, never a default: Write reports `create` or `update`; an
 * Edit of a file that did not exist reports no `originalFile`. Without such evidence the kind is unknown.
 */
export function claudeCodeChangeKind(result: unknown): AgentFileChange['changeKind'] {
  if (result === undefined || result === null || typeof result !== 'object') return 'unknown';
  const output = nativeRecord(result);
  if (output.type === 'create') return 'created';
  if (output.type === 'update') return 'modified';
  if (!Object.hasOwn(output, 'originalFile')) return 'unknown';
  return output.originalFile === null ? 'created' : typeof output.originalFile === 'string' ? 'modified' : 'unknown';
}

function textParts(value: unknown): readonly string[] {
  const text = nativeString(value);
  if (text !== undefined) return text ? [text] : [];
  return nativeArray(value).flatMap((part) => {
    const text = nativeString(part) ?? nativeString(nativeRecord(part).text);
    return text ? [text] : [];
  });
}

/** Structured streams and result strings may be exact copies of text in the model-facing block. */
export function claudeCodeToolResultParts(kind: ClaudeCodeToolClass, block: NativeRecord, result: unknown): readonly string[] {
  const output = nativeRecord(result);
  const native = kind === 'command' ? [...textParts(output.stdout), ...textParts(output.stderr)]
    : kind === 'web' ? textParts(output.result) : [];
  const content = textParts(block.content);
  const structured = textParts(result);
  const copied = native.join('') === content.join('') || native.some((part) => content.length === 1 && part === content[0]);
  const copies = copied ? native : [...native, ...content];
  return [...copies, ...structured.filter((part) => !copies.includes(part))];
}

/** Bash `run_in_background` and Agent `async_launched` results keep their items open until task completion. */
export function claudeCodeBackgroundTaskId(result: unknown): string | undefined {
  const output = nativeRecord(result);
  return nativeString(output.backgroundTaskId) ?? (output.status === 'async_launched' ? nativeString(output.agentId) : undefined);
}
