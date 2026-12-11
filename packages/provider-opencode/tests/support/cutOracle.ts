// ------------------------------------------------------------------------------------------------
//                cutOracle.ts - What a cut replay must have published, read from the native events alone - Node test support
// ------------------------------------------------------------------------------------------------

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent } from '../../src/testing/index.js';
import { ENDS, turnWindows, type CutRun } from './cutPoints.js';
import { heldRun } from './d56Oracle.js';
import { OPENCODE_TEST_SESSION } from './harness.js';

/** Item details that come from OpenCode's own values; once shown, an item keeps them to its end. */
const NATIVE_DETAILS = ['commandSummary', 'workingPath', 'exitCode', 'toolName', 'actionSummary', 'serverName', 'querySummary'] as const;

export interface CutFacts {
  /** Native text channels (a session's text or reasoning part) compared, items checked closed, and commands whose details were compared. */
  readonly channels: number;
  readonly items: number;
  readonly commands: number;
}

type Data = Readonly<Record<string, any>>;
const record = (value: unknown): Data | undefined => (value && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined);
const count = (value: unknown) => (Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined);

/** The native events the turns up to the cut mapped: each prompt's, from OpenCode's delivery of it to its end or the cut. */
function mapped(events: readonly OpenCodeRecordedEvent[], cut: number): readonly Data[] {
  const windows = turnWindows(events);
  return events.flatMap((entry, index) => (index <= cut && windows.some((window) => window.delivered !== undefined && window.delivered <= index
    && index <= (window.end ?? Number.POSITIVE_INFINITY)) ? [entry.event as Data] : []));
}

/** A native part's text, and whether it may continue: OpenCode ended neither the part nor its subagent's execution. */
type Channel = Readonly<{ text: string; continues: boolean; open: boolean }>;

/** Per session and kind, each native part's text, in the order its first event arrived. */
function nativeChannels(events: readonly Data[]): Map<string, Channel[]> {
  const parts = new Map<string, { session: string; group: string; deltas: string; ended?: string }>();
  const executed = new Set(events.filter((event) => ENDS.has(event.type)).map((event) => String(event.data.sessionID)));
  for (const event of events) {
    const match = /^session\.(text|reasoning)\.(started|delta|ended)$/u.exec(event.type);
    if (!match) continue;
    const key = [event.data.sessionID, match[1], event.data.assistantMessageID, event.data.ordinal ?? 0].join('|');
    const part = parts.get(key) ?? parts.set(key, { session: String(event.data.sessionID),
      group: `${event.data.sessionID}|${match[1] === 'text' ? 'assistant_message' : 'reasoning'}`, deltas: '' }).get(key)!;
    if (match[2] === 'delta' && typeof event.data.delta === 'string') part.deltas += event.data.delta;
    if (match[2] === 'ended' && typeof event.data.text === 'string') part.ended = event.data.text;
  }
  const groups = new Map<string, Channel[]>();
  // An ended text extends the deltas, the deltas carry it whole, or it rewrote them and is published whole after them as
  // the next item: nothing published is retracted, and nothing the deltas carried is published again.
  for (const part of parts.values()) {
    const texts = !part.ended ? [part.deltas] : part.ended.startsWith(part.deltas) ? [part.ended]
      : part.deltas.startsWith(part.ended) ? [part.deltas] : [part.deltas, part.ended];
    const continues = part.ended === undefined && part.session !== OPENCODE_TEST_SESSION && !executed.has(part.session);
    (groups.get(part.group) ?? groups.set(part.group, []).get(part.group)!)
      .push(...texts.map((text) => ({ text, continues, open: part.ended === undefined })));
  }
  return groups;
}

/**
 * Each text as published: a part carried into a next turn still holds exactly the run D56 holds while its value continues
 * (a beginning of a value the run protects, such as its server password), and every other text is published whole.
 */
function publishedAs(want: readonly Channel[], got: readonly Item[], run: CutRun): boolean {
  return want.length === got.length && want.every((channel, index) => {
    const item = got[index]!;
    const held = channel.text.slice(0, channel.text.length - heldRun(channel.text, run.protectedValues).length);
    if (run.carries && channel.continues) return item.text === held;
    if (run.readerLeftAt !== undefined && channel.open && item.completed === 0 && item.text === held) return true;
    return item.text === channel.text;
  });
}

/** Per shell call, what OpenCode reported about it by the cut: its command, its shell's directory and its exit. */
function nativeCommands(events: readonly Data[], workspace: string): Map<string, Readonly<{ commandSummary?: string; workingPath?: string; exitCode?: number }>> {
  const calls = new Map<string, { command?: string; shell?: string; exit?: number }>();
  const shells = new Map<string, { cwd?: string; exit?: number }>();
  for (const event of events) {
    const key = `${event.data.sessionID}|${event.data.id}`;
    if (event.type === 'session.tool.input.started' && event.data.name === 'shell') calls.set(key, {});
    const call = calls.get(key);
    if (call && event.type === 'session.tool.called' && typeof record(event.data.input)?.command === 'string') call.command = record(event.data.input)!.command;
    if (call && typeof record(event.data.metadata)?.shellID === 'string') call.shell = record(event.data.metadata)!.shellID;
    if (call && event.type === 'session.tool.success') call.exit = count(record(event.data.metadata)?.exit) ?? call.exit;
    if (event.type === 'shell.created') shells.set(String(record(event.data.info)?.id), { cwd: record(event.data.info)?.cwd });
    if (event.type === 'shell.exited' && shells.has(String(event.data.id))) shells.get(String(event.data.id))!.exit = count(event.data.exit);
  }
  const relative = (cwd: unknown) => (cwd === workspace ? '.' : typeof cwd === 'string' && cwd.startsWith(`${workspace}/`) ? cwd.slice(workspace.length + 1) : undefined);
  return new Map([...calls].map(([key, call]) => {
    const shell = call.shell === undefined ? undefined : shells.get(call.shell);
    const workingPath = relative(shell?.cwd);
    const exitCode = call.exit ?? shell?.exit;
    return [key, { ...(call.command ? { commandSummary: call.command } : {}), ...(workingPath ? { workingPath } : {}), ...(exitCode === undefined ? {} : { exitCode }) }];
  }));
}

type Item = { kind: string; group: string; text: string; snapshots: Data[]; completed: number; after: number };

function publishedItems(outputs: readonly AgentProviderOutput[]): Map<string, Item> {
  const items = new Map<string, Item>();
  for (const output of outputs) {
    if (output.kind !== 'event') continue;
    const { event } = output;
    const id = record(event.payload)?.itemId;
    if (typeof id !== 'string') continue;
    const refs = event.providerRefs ?? {};
    const item = items.get(id);
    if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
      const payload = event.payload as Data;
      const current = item ?? items.set(id, { kind: payload.itemKind, group: `${refs.conversationId}|${payload.itemKind}|${refs.itemId}`, text: '',
        snapshots: [], completed: 0, after: 0 }).get(id)!;
      if (current.completed > 0) current.after += 1;
      current.snapshots.push(payload);
      if (event.type === 'item.completed') current.completed += 1;
    } else if (event.type === 'content.delta' && item) {
      if (item.completed > 0) item.after += 1;
      item.text += event.payload.delta;
    }
  }
  return items;
}

/** What the cut replay got wrong against the native events through the cut; and what it compared. */
export function cutProblems(events: readonly OpenCodeRecordedEvent[], cut: number, run: CutRun, label: string): Readonly<{ problems: string[]; facts: CutFacts }> {
  // The recording as the scripted server sends it: its workspace and home named as this run's.
  const localized = JSON.parse(JSON.stringify(events).replaceAll('/srv/agenai/workspace', run.workspace).replaceAll('/home/someone', run.home)) as typeof events;
  const native = mapped(localized, cut);
  const items = publishedItems(run.outputs);
  const problems: string[] = [];
  const readerLeft = run.readerLeftAt !== undefined;
  if (readerLeft && (run.error !== 'AbortError: The caller left at the cut.' || run.outputs.length !== run.readerLeftAt)) {
    problems.push(`${label}: the reader did not stop delivering output at the caller's abort`);
  }
  for (const [id, item] of items) {
    if ((readerLeft ? item.completed > 1 : item.completed !== 1) || item.after > 0) {
      problems.push(`${label}: item ${item.kind} ${id} completed ${item.completed} times, ${item.after} outputs after`);
    }
    const last = record(item.snapshots.at(-1)?.details) ?? {};
    for (const snapshot of item.snapshots) {
      for (const key of NATIVE_DETAILS) {
        const shown = record(snapshot.details)?.[key];
        if (shown !== undefined && last[key] !== shown) problems.push(`${label}: ${item.kind} lost ${key} ${JSON.stringify(shown)} at its end`);
      }
    }
  }
  const published = new Map<string, Item[]>();
  for (const item of items.values()) {
    if (item.kind !== 'assistant_message' && item.kind !== 'reasoning') continue;
    const group = item.group.split('|').slice(0, 2).join('|');
    (published.get(group) ?? published.set(group, []).get(group)!).push(item);
  }
  const channels = nativeChannels(native);
  for (const group of new Set([...channels.keys(), ...published.keys()])) {
    const [want, got] = [channels.get(group) ?? [], published.get(group) ?? []];
    if (!publishedAs(want, got, run)) {
      problems.push(`${label}: ${group} published ${JSON.stringify(got.map((item) => item.text))}, OpenCode sent ${JSON.stringify(want.map((channel) => channel.text))}`);
    }
  }
  const commands = nativeCommands(native, run.workspace);
  for (const [key, expected] of commands) {
    const item = [...items.values()].find((candidate) => candidate.kind === 'command_execution' && candidate.group === `${key.split('|')[0]}|command_execution|${key.split('|')[1]}`);
    const details = record(item?.snapshots.at(-1)?.details) ?? {};
    for (const [field, value] of Object.entries(expected)) {
      if (details[field] !== value) problems.push(`${label}: command ${key} ends with ${field} ${JSON.stringify(details[field])}, OpenCode reported ${JSON.stringify(value)}`);
    }
  }
  const usage = native.some((event) => event.type === 'session.usage.updated');
  if (usage && !readerLeft && !run.outputs.some((output) => output.kind === 'event' && output.event.type === 'usage.observed')) {
    problems.push(`${label}: OpenCode's usage was never published`);
  }
  return { problems, facts: { channels: [...channels.values()].reduce((total, list) => total + list.length, 0), items: items.size, commands: commands.size } };
}
