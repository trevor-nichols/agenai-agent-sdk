// ------------------------------------------------------------------------------------------------
//                cutPointModel.ts - What a cut turn must publish, computed from Codex's messages and the instance's credentials alone - Dependencies: agent-protocol
// ------------------------------------------------------------------------------------------------

import { relative } from 'node:path';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../../src/node/protocol.js';
import type { ExitKind } from './cutPointPlay.js';

const STREAMS: Readonly<Record<string, string>> = {
  'item/agentMessage/delta': 'assistant_text',
  'item/plan/delta': 'plan_text',
  'item/reasoning/summaryTextDelta': 'reasoning_summary',
  'item/reasoning/textDelta': 'reasoning_text',
  'item/commandExecution/outputDelta': 'command_output',
  'item/fileChange/outputDelta': 'file_change_output',
};

const record = (value: unknown): CodexJsonObject =>
  (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}) as CodexJsonObject;
const texts = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The text an item carries whole, by stream and part. */
function copies(item: CodexJsonObject): (readonly [string, string, unknown])[] {
  switch (item.type) {
    case 'agentMessage': return [['assistant_text', 'text', item.text]];
    case 'plan': return [['plan_text', 'text', item.text]];
    case 'reasoning': return [
      ...texts(item.summary).map((text, index) => ['reasoning_summary', `summary ${index}`, text] as const),
      ...texts(item.content).map((text, index) => ['reasoning_text', `content ${index}`, text] as const),
    ];
    case 'commandExecution': return [['command_output', 'text', item.aggregatedOutput]];
    default: return [];
  }
}

const partOf = (method: string, params: CodexJsonObject) => method === 'item/reasoning/summaryTextDelta'
  ? `summary ${String(params.summaryIndex ?? 0)}` : method === 'item/reasoning/textDelta' ? `content ${String(params.contentIndex ?? 0)}` : 'text';

interface NativePart { readonly key: string; readonly thread: string; readonly item: string; text: string }

export interface NativeTurn {
  /** Each part's text in the order its first piece or copy came: a stream's later part ends its earlier ones. */
  readonly parts: readonly NativePart[];
  /** The latest snapshot Codex sent of each item, by its id, its thread, and whether that thread's turn ended after it started. */
  readonly items: ReadonlyMap<string, Readonly<{ thread: string; item: CodexJsonObject; completed: boolean; turnEnded: boolean }>>;
  /** Threads whose own turn Codex ended. */
  readonly ended: ReadonlySet<string>;
}

/** Codex's text per stream part and its items' latest snapshots, from what it sent. */
export function nativeTurn(messages: readonly CodexAppServerInboundMessage[]): NativeTurn {
  const parts = new Map<string, NativePart>();
  const items = new Map<string, { thread: string; item: CodexJsonObject; completed: boolean; turnEnded: boolean }>();
  const ended = new Set<string>();
  const patches = new Map<string, string>();
  const part = (thread: string, item: string, stream: string, name: string) => {
    const key = `${thread} ${item} ${stream}`;
    const id = `${key} ${name}`;
    if (!parts.has(id)) parts.set(id, { key, thread, item, text: '' });
    return parts.get(id)!;
  };
  for (const message of messages) {
    if (!('method' in message)) continue;
    const params = record(message.params);
    const thread = String(params.threadId);
    const stream = STREAMS[message.method];
    if (stream !== undefined && typeof params.delta === 'string') part(thread, String(params.itemId), stream, partOf(message.method, params)).text += params.delta;
    if (message.method === 'turn/completed') {
      ended.add(thread);
      for (const entry of items.values()) if (entry.thread === thread) entry.turnEnded = true;
    }
    const patchUpdate = message.method === 'item/fileChange/patchUpdated';
    if (!patchUpdate && message.method !== 'item/started' && message.method !== 'item/completed') continue;
    const item = patchUpdate ? { type: 'fileChange', id: params.itemId, changes: params.changes } : record(params.item);
    const id = String(item.id);
    if (item.type === 'fileChange') {
      const changes = texts(item.changes).map(record);
      for (const [index, { path, diff }] of changes.entries()) {
        const key = JSON.stringify([thread, id, path, changes.slice(0, index).filter((entry) => entry.path === path).length]);
        if (typeof diff !== 'string') continue;
        const previous = patches.get(key) ?? '';
        if (diff === previous) continue;
        patches.set(key, diff);
        // Each patch is its own whole text and can arrive between pieces of apply_patch's output.
        part(thread, id, 'file_change_output', `patch ${patches.size} ${index} ${parts.size}`).text = diff.startsWith(previous) ? diff.slice(previous.length) : diff;
      }
    }
    for (const [copyStream, name, text] of copies(item)) {
      const target = part(thread, id, copyStream, name);
      if (typeof text === 'string' && text.startsWith(target.text)) target.text = text;
    }
    const previous = items.get(id);
    const completed = message.method === 'item/completed' && !(item.type === 'commandExecution' && item.status === 'futureStatus');
    items.set(id, { thread, item: { ...previous?.item, ...item }, completed, turnEnded: previous?.turnEnded ?? false });
  }
  return { parts: [...parts.values()].filter(({ text }) => text !== ''), items, ended };
}

/** The end of `text` that could begin a credential: the guard holds it until its item's outcome. */
export function heldTail(text: string, credentials: readonly string[]): string {
  const longest = Math.max(0, ...credentials.map(({ length }) => length));
  for (let start = Math.max(0, text.length - longest + 1); start < text.length; start += 1) {
    const rest = text.slice(start);
    if (credentials.some((credential) => credential.length > rest.length && credential.startsWith(rest))) return rest;
  }
  return '';
}

// ------------------------------------------------------------------------------------------------
//                The Published Side
// ------------------------------------------------------------------------------------------------

export interface PublishedTurn {
  readonly texts: ReadonlyMap<string, string>;
  /** Each item's last published snapshot, by Codex's item id, and whether it reached a terminal. */
  readonly items: ReadonlyMap<string, Readonly<{ snapshot: Record<string, unknown>; closed: boolean }>>;
  /** Items a turn's end left open, each reported once with a diagnostic. */
  readonly leftOpen: readonly string[];
}

export function publishedTurn(events: readonly AgentEvent[]): PublishedTurn {
  const published = new Map<string, string>();
  const items = new Map<string, { snapshot: Record<string, unknown>; closed: boolean }>();
  const leftOpen: string[] = [];
  for (const event of events) {
    const refs = event.providerRefs;
    if (event.type === 'content.delta') {
      const key = `${refs?.conversationId} ${refs?.itemId} ${event.payload.streamKind}`;
      published.set(key, `${published.get(key) ?? ''}${event.payload.delta}`);
    } else if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
      items.set(String(refs?.itemId), {
        snapshot: event.payload as unknown as Record<string, unknown>,
        closed: event.type === 'item.completed' || ['completed', 'failed', 'canceled'].includes(event.payload.status),
      });
    } else if (event.type === 'provider.diagnostic' && event.payload.code === 'codex_subagent_item_open') {
      leftOpen.push(String(refs?.itemId));
    }
  }
  return { texts: published, items, leftOpen };
}

// ------------------------------------------------------------------------------------------------
//                Expectations
// ------------------------------------------------------------------------------------------------

/**
 * The text each stream must have published: all Codex sent, but for a credential-held end of a part whose
 * item Codex has not completed and whose thread the exit did not end. Every exit ends the main thread's
 * turn; stopping Codex's process ends every thread it ran.
 */
export function expectedTexts(native: NativeTurn, exit: ExitKind, mainThread: string, credentials: readonly string[]): Map<string, string> {
  const stoppedProcess = (exit === 'crash' || exit === 'close') && !native.ended.has(mainThread);
  const threadEnded = (thread: string) => thread === mainThread || native.ended.has(thread) || stoppedProcess;
  const expected = new Map<string, string>();
  native.parts.forEach((part, index) => {
    const later = native.parts.slice(index + 1).some(({ key }) => key === part.key);
    const released = later || threadEnded(part.thread) || native.items.get(part.item)?.completed === true;
    expected.set(part.key, `${expected.get(part.key) ?? ''}${released ? part.text : part.text.slice(0, part.text.length - heldTail(part.text, credentials).length)}`);
  });
  return expected;
}

/**
 * The details a snapshot of `item` must carry: a command's line, directory, exit code and duration, a change's
 * paths, a tool call's server, tool and duration.
 */
export function expectedDetails(item: CodexJsonObject, workingDirectory: string): Record<string, unknown> {
  const details: Record<string, unknown> = {};
  if (typeof item.durationMs === 'number') details.durationMs = item.durationMs;
  if (item.type === 'commandExecution') {
    if (typeof item.command === 'string') details.commandSummary = item.command;
    if (typeof item.cwd === 'string') details.workingPath = relative(workingDirectory, item.cwd) || '.';
    if (typeof item.exitCode === 'number') details.exitCode = item.exitCode;
  }
  if (item.type === 'fileChange') {
    details.changes = texts(item.changes).map((change) => relative(workingDirectory, String(record(change).path))).sort();
  }
  if (item.type === 'mcpToolCall' && typeof item.server === 'string') details.serverName = item.server;
  if ((item.type === 'mcpToolCall' || item.type === 'collabAgentToolCall') && typeof item.tool === 'string') details.toolName = item.tool;
  if (item.type === 'dynamicToolCall' && typeof item.tool === 'string') {
    details.toolName = typeof item.namespace === 'string' && item.namespace !== '' ? `${item.namespace}.${item.tool}` : item.tool;
    if (typeof item.success === 'boolean') details.success = item.success;
  }
  if (item.type === 'sleep') details.toolName = 'sleep';
  return details;
}

/** The details `snapshot` carries of those `expectedDetails` names. */
export function carriedDetails(snapshot: Record<string, unknown> | undefined, expected: Record<string, unknown>): Record<string, unknown> {
  const details = record(snapshot?.details);
  return Object.fromEntries(Object.keys(expected).map((name) => [name, name === 'changes'
    ? texts(details.changes).map((change) => record(change).path).sort() : details[name]]));
}
