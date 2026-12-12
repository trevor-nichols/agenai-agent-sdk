// ------------------------------------------------------------------------------------------------
//                cutText.ts - Native text channels for the cut-point replay
// ------------------------------------------------------------------------------------------------

import { AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, type AgentEvent } from '@agen-ai/agent-protocol';

import type { RecordedEvent } from './recordings.js';

type Native = RecordedEvent;
type Channel = 'assistant_text' | 'reasoning_text' | 'command_output' | 'file_change_output' | 'unknown';
type Channels = Record<Channel, string>;
type Block = { channel: Channel; seen: string; streamed: number; final?: string; stopped?: boolean };

const channels = (): Channels => ({ assistant_text: '', reasoning_text: '', command_output: '', file_change_output: '', unknown: '' });
const channelOf = (type: unknown) => type === 'text' ? 'assistant_text' : type === 'thinking' ? 'reasoning_text' : undefined;
const workspace = '/workspace/project';
const filePath = (path: unknown) => typeof path !== 'string' ? undefined
  : path.startsWith(`${workspace}/`) ? path.slice(workspace.length + 1) : path.startsWith('/') ? undefined : path;

function patchLines(prefix: string, text: string): string {
  if (text === '') return '';
  return text.replace(/\n$/u, '').split('\n').map((line) => `${prefix}${line}\n`).join('');
}

function created(path: string, content: string): string {
  const lines = patchLines('+', content);
  const count = lines.split('\n').length - 1;
  return `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${count} @@\n${lines}${content.endsWith('\n') ? '' : '\\ No newline at end of file\n'}`;
}

function proposal(tool: Native): string {
  const input = tool.input;
  const raw = input?.file_path ?? input?.notebook_path;
  const relative = filePath(raw);
  const path = relative ?? raw;
  if (!path) return '';
  // Cut replays use an empty workspace.
  if (tool.name === 'Write' && typeof input.content === 'string') {
    return relative ? created(path, input.content)
      : `--- a/${path}\n+++ b/${path}\n@@ Claude's proposed content @@\n${patchLines('+', input.content)}`;
  }
  if (tool.name !== 'Edit' && tool.name !== 'MultiEdit') return '';
  const edits: Native[] = tool.name === 'Edit' ? [input] : input.edits;
  const hunks = edits.flatMap((edit) => typeof edit.old_string !== 'string' || typeof edit.new_string !== 'string' ? []
    : [`@@ Claude's proposed edit${edit.replace_all === true ? ' of every occurrence' : ''} @@\n`
      + patchLines('-', edit.old_string) + patchLines('+', edit.new_string)]);
  return hunks.length ? `--- a/${path}\n+++ b/${path}\n${hunks.join('')}` : '';
}

function applied(tool: Native, result: Native): string {
  if (!['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool.name)) return '';
  const path = filePath(result?.filePath ?? result?.notebook_path ?? result?.notebookPath ?? tool.input?.file_path ?? tool.input?.notebook_path);
  const added = result?.type === 'create' || (result?.type !== 'update' && result?.originalFile === null);
  if (!path || (!added && result?.type !== 'update' && typeof result?.originalFile !== 'string')) return '';
  const hunks = (result.structuredPatch ?? []) as Native[];
  if (hunks.length > 0) {
    return `--- ${added ? '/dev/null' : `a/${path}`}\n+++ b/${path}\n`
      + hunks.map((hunk) => `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join('\n')}\n`).join('');
  }
  return added && typeof result.content === 'string' ? created(path, result.content) : '';
}

function textParts(value: unknown): string[] {
  if (typeof value === 'string') return value ? [value] : [];
  return Array.isArray(value) ? value.flatMap((part: unknown) => {
    const text = typeof part === 'object' && part !== null && 'text' in part ? part.text : part;
    return typeof text === 'string' && text !== '' ? [text] : [];
  }) : [];
}

function toolResult(tool: Native, block: Native, result: Native): string {
  const display = tool.name === 'Bash' ? textParts(result?.stdout).concat(textParts(result?.stderr))
    : ['WebSearch', 'WebFetch'].includes(tool.name) ? textParts(result?.result) : [];
  const modelView = textParts(block.content);
  const same = modelView.join('') === display.join('') || (modelView.length === 1 && display.includes(modelView[0]!));
  const received = same ? display : [...display, ...modelView];
  return received.concat(textParts(result).filter((part) => !received.includes(part))).join('');
}

/** Append only newly observed text, at the position of the native observation in its channel. */
export function nativeTexts(events: readonly Native[], from: number) {
  const text = channels();
  const summaries: string[] = [];
  const blocks = new Map<string, Block>();
  const streaming = new Map<string, string>();
  const frames = new Map<string, number>();
  const unclaimed = new Map<string, number[]>();
  const inputs = new Map<string, { id: string; name: string; fragments: string }>();
  const tools = new Map<string, { part: Native; startedHere: boolean }>();
  /** Each hook's output so far (Claude reports it whole in every frame), once its item is open; settled hooks take no more. */
  const hooks = new Map<string, string>();
  const settledHooks = new Set<string>();
  for (const event of events.slice(0, from)) {
    if (event.kind !== 'message' || event.message.type !== 'assistant') continue;
    for (const part of event.message.message.content as Native[]) {
      if (part.type === 'tool_use') tools.set(part.id, { part, startedHere: false });
    }
  }
  const advance = (block: Block, fragment: string, offset: number) => {
    const end = offset + fragment.length;
    if (offset <= block.seen.length && end > block.seen.length && block.seen.startsWith(fragment.slice(0, block.seen.length - offset), offset)) {
      const suffix = fragment.slice(block.seen.length - offset);
      text[block.channel] += suffix;
      block.seen += suffix;
    }
  };
  const flush = (block: Block) => {
    if (block.final === undefined) return;
    if (block.final.length > AGENT_PROTOCOL_SUMMARY_MAX_LENGTH) text[block.channel] += block.final;
    else summaries.push(block.final);
    delete block.final;
  };
  for (const event of events.slice(from)) {
    const message = event.message as Native | undefined;
    if (event.kind !== 'message' || !message) continue;
    const scope = String(message.agent_id ?? message.parent_tool_use_id ?? 'main');
    if (message.type === 'stream_event') {
      const native = message.event as Native;
      if (native.type === 'message_start') streaming.set(scope, native.message?.id);
      const prefix = `${scope}\0${streaming.get(scope)}\0`;
      const key = prefix + String(native.index);
      if (native.content_block?.type === 'tool_use') {
        inputs.set(key, { id: native.content_block.id, name: native.content_block.name, fragments: '' });
      }
      const input = inputs.get(key);
      if (input && native.delta?.type === 'input_json_delta') input.fragments += native.delta.partial_json;
      const channel = channelOf(native.content_block?.type);
      if (native.type === 'content_block_start') {
        const owner = `${scope}\0${streaming.get(scope)}`;
        unclaimed.set(owner, [...(unclaimed.get(owner) ?? []), native.index]);
      }
      if (native.type === 'content_block_start' && channel) blocks.set(key, { channel, seen: '', streamed: 0 });
      const block = blocks.get(key);
      if (native.type === 'content_block_delta' && block) {
        const fragment = String(native.delta?.text ?? native.delta?.thinking ?? '');
        advance(block, fragment, block.streamed);
        block.streamed += fragment.length;
      }
      if (native.type === 'content_block_stop' && block) { block.stopped = true; flush(block); }
      if (native.type === 'message_stop') for (const [id, entry] of blocks) {
        if (id.startsWith(prefix)) { entry.stopped = true; flush(entry); }
      }
    } else if (message.type === 'assistant') {
      const id = message.message.id as string;
      const parts = message.message.content as Native[];
      const positions = unclaimed.get(`${scope}\0${id}`);
      const first = positions?.[0] ?? frames.get(`${scope}\0${id}`) ?? 0;
      positions?.splice(0, parts.length);
      frames.set(`${scope}\0${id}`, first + parts.length);
      for (const [offset, part] of parts.entries()) {
        for (const [key, input] of inputs) if (input.id === part.id) inputs.delete(key);
        if (part.type === 'tool_use' && !tools.has(part.id)) {
          tools.set(part.id, { part, startedHere: true });
          text.file_change_output += proposal(part);
        }
        const channel = channelOf(part.type);
        if (!channel) continue;
        const key = `${scope}\0${id}\0${first + offset}`;
        const streamed = blocks.get(key);
        const block = streamed ?? { channel, seen: '', streamed: 0 };
        const snapshot = String(part.text ?? part.thinking ?? '');
        if (snapshot.startsWith(block.seen)) advance(block, snapshot, 0);
        else if (!block.seen.startsWith(snapshot)) block.final = snapshot;
        if (!streamed || block.stopped) flush(block);
        blocks.set(key, block);
      }
    } else if (message.type === 'user' && message.isReplay !== true) {
      for (const part of (message.message?.content ?? []) as Native[]) {
        if (part.type !== 'tool_result') continue;
        const call = tools.get(part.tool_use_id);
        if (!call) continue;
        const { part: tool, startedHere } = call;
        const result = message.tool_use_result;
        const diff = applied(tool, result);
        if (!startedHere || diff !== proposal(tool) || result?.userModified === true) text.file_change_output += diff;
        const channel = tool.name === 'Bash' ? 'command_output'
          : ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool.name) ? 'file_change_output' : 'unknown';
        text[channel] += toolResult(tool, part, result);
        tools.delete(part.tool_use_id);
      }
    } else if (message.type === 'system' && typeof message.subtype === 'string' && message.subtype.startsWith('hook_') && typeof message.hook_id === 'string') {
      const id = message.hook_id;
      if (settledHooks.has(id)) continue;
      if (message.subtype === 'hook_started' && !hooks.has(id)) hooks.set(id, '');
      const output = typeof message.output === 'string' ? message.output : typeof message.stdout === 'string' ? message.stdout : '';
      const seen = hooks.get(id);
      const open = seen !== undefined || (message.subtype === 'hook_response' && output !== '');
      if (open && message.subtype !== 'hook_started' && output.length > (seen ?? '').length && output.startsWith(seen ?? '')) {
        text.unknown += output.slice((seen ?? '').length);
        hooks.set(id, output);
      }
      if (message.subtype === 'hook_response' && ['success', 'error', 'cancelled'].includes(String(message.outcome))) settledHooks.add(id);
    } else if (message.type === 'system' && message.subtype === 'local_command_output') {
      text.assistant_text += String(message.content ?? '');
    }
  }
  for (const { name, fragments } of inputs.values()) {
    // The recordings stream file paths and edit text as top-level JSON strings. Count all received characters,
    // including those of the last string when the cut falls before its closing quote.
    const input: Native = {};
    for (const match of fragments.matchAll(/"([a-z_]+)"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/gu)) {
      try { input[match[1]!] = JSON.parse('"' + match[2] + '"'); } catch { /* Incomplete escape. */ }
    }
    if (name === 'Edit' || name === 'Write') text.file_change_output += proposal({ name, input });
  }
  for (const block of blocks.values()) flush(block);
  for (const channel of Object.keys(text) as Channel[]) text[channel] = text[channel].replaceAll(workspace, '/workspace');
  return { text, summaries: summaries.map((summary) => summary.replaceAll(workspace, '/workspace')) };
}

export function publishedTexts(events: readonly AgentEvent[]) {
  const text = channels();
  const summaries: string[] = [];
  for (const event of events) {
    if (event.type === 'content.delta') {
      const { streamKind, delta } = event.payload as { streamKind: Channel; delta: string };
      if (Object.hasOwn(text, streamKind)) text[streamKind] += delta;
    }
    if (event.type === 'item.completed' && (event.payload.itemKind === 'assistant_message' || event.payload.itemKind === 'reasoning')
      && event.payload.summary !== undefined) summaries.push(event.payload.summary);
  }
  return { text, summaries };
}
