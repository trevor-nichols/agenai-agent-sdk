// ------------------------------------------------------------------------------------------------
//                eventSources.ts - The recordings, and copies holding the documented values no recording has where the provider branches (D36) - Node test support
// ------------------------------------------------------------------------------------------------

import { OPENCODE_RECORDINGS, readOpenCodeRecording, type OpenCodeRecordedEvent, type OpenCodeRecording } from '../../src/testing/index.js';
import { readOpenCodeOpenApi } from './schema.js';

type Data = Record<string, unknown>;
const record = (value: unknown): Data | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined;

/** The events one drive replays: a recording as OpenCode 2.2.5 sent it, or a copy of one. */
export interface EventSource {
  readonly name: string;
  /** The recording whose drive runs it. */
  readonly recording: OpenCodeRecording;
  readonly events: readonly OpenCodeRecordedEvent[];
  /** A copy, which the scripted server replays from its own list. */
  readonly derived: boolean;
}

const doc = readOpenCodeOpenApi();

/** The values OpenCode's document allows at one property of a component. */
function documented(component: string, property: string): readonly string[] {
  const values = record(record(doc.components.schemas[component]?.properties)?.[property])?.enum;
  if (!Array.isArray(values) || values.length === 0) throw new Error(`OpenCode's document lists no values at ${component}.${property}`);
  return values.map(String);
}

/** `recording` with `change` applied to a copy of each event's data; an event it returns `undefined` for is left out. */
function copied(name: string, recording: OpenCodeRecording, change: (type: string, data: Data) => Data | undefined): EventSource {
  const events = readOpenCodeRecording(recording).flatMap((entry) => {
    const data = change(entry.event.type, structuredClone(entry.event.data) as Data);
    return data ? [{ ...entry, event: { ...entry.event, data } }] : [];
  });
  return { name, recording, events, derived: true };
}

const todos = (type: string, data: Data) => (type === 'session.tool.success' && Array.isArray(record(data.metadata)?.todos)
  ? (record(data.metadata)!.todos as unknown[]).map(record).filter((todo): todo is Data => todo !== undefined) : []);

/** Every file status `FileDiff.Info` documents beside the recorded ones, on the files OpenCode's patch result lists. */
const FILE_STATUSES = copied('native-turn, with every documented file status', 'native-turn', (type, data) => {
  const files = type === 'session.tool.success' ? record(data.metadata)?.files : undefined;
  if (Array.isArray(files)) {
    const listed = new Set(files.map((file) => record(file)?.status));
    for (const status of documented('FileDiff.Info', 'status').filter((value) => !listed.has(value))) {
      files.push({ file: `parity/${status}.txt`, patch: '', additions: 0, deletions: 0, status });
    }
  }
  return data;
});

const MOVED_CALL = 'call_xQKCF9ZFGTWsmuYXDr0in1y0';
const [MOVED_FROM, MOVED_TO] = ['src/math.ts', 'src/arithmetic.ts'];
const moving = (patchText: string) => patchText.replace(`*** Update File: ${MOVED_FROM}\n`, `$&*** Move to: ${MOVED_TO}\n`);

/**
 * The recorded patch made a move, as OpenCode 2.2.5 reports one (`packages/core/src/tool/plugin/patch.ts`): its
 * permission names both paths, and its result names the destination alone, `modified`.
 */
const PATCH_MOVE = copied('native-turn, its patch a move', 'native-turn', (type, data) => {
  if (data.id !== MOVED_CALL && record(data.source)?.id !== MOVED_CALL) return data;
  const input = record(data.input);
  if (typeof input?.patchText === 'string') input.patchText = moving(input.patchText);
  if (type === 'session.tool.input.ended' && typeof data.text === 'string') {
    data.text = JSON.stringify({ patchText: moving(String(record(JSON.parse(data.text))?.patchText)) });
  }
  const metadata = record(data.metadata);
  (Array.isArray(metadata?.files) ? metadata.files : []).map(record).forEach((file) => { if (file) file.file = MOVED_TO; });
  if (type === 'permission.asked' && metadata) {
    data.resources = [MOVED_FROM, MOVED_TO];
    metadata.filepath = `${MOVED_FROM}, ${MOVED_TO}`;
  }
  (Array.isArray(data.content) ? data.content : []).map(record).forEach((part) => {
    if (typeof part?.text === 'string') part.text = part.text.replace(`M ${MOVED_FROM}`, `M ${MOVED_TO}`);
  });
  return data;
});

/** The recorded shell command moved to the background, as OpenCode 2.2.5's shell tool reports one (`packages/core/src/tool/plugin/shell.ts`). */
const SHELL_BACKGROUND = copied('native-turn, its shell command in the background', 'native-turn', (type, data) => {
  const metadata = type === 'session.tool.success' ? record(data.metadata) : undefined;
  if (metadata?.exit === undefined) return data;
  return { ...data, metadata: { status: 'running', truncated: false, shellID: 'sh_parity_background' },
    content: [{ type: 'text', text: 'Command moved to the background (shell ID: sh_parity_background).' }] };
});

/** The priorities OpenCode's todo lists carried before 2.2.5 (no recording has one), in turn on every todo. */
const TODO_PRIORITIES = copied('todos-mcp-question-subagent, with todo priorities', 'todos-mcp-question-subagent', (type, data) => {
  todos(type, data).forEach((todo, index) => { todo.priority = ['high', 'medium', 'low'][index % 3]; });
  return data;
});

/**
 * Each compaction reason the document lists, at OpenCode's start and end, and each with the start unseen: the provider
 * reads an end's reason only for a compaction whose start the turn did not see.
 */
const COMPACTIONS = documented('Session.Message.Compaction.Completed', 'reason').flatMap((reason) => [false, true].flatMap((unseen) => {
  if (reason === 'manual' && !unseen) return [];
  return [copied(`compaction, reason ${reason}${unseen ? ', its start unseen' : ''}`, 'compaction', (type, data) => {
    if (unseen && type === 'session.compaction.started') return undefined;
    return type === 'session.compaction.started' || type === 'session.compaction.ended' ? { ...data, reason } : data;
  })];
}));

/**
 * OpenCode's notices of a degraded state, as 2.2.5 defines them (`packages/schema/src/tui-event.ts`,
 * `session-status-event.ts`, `session-event.ts`), inside the recorded turn before its execution succeeds: a warning
 * and an informational toast, a retry status with OpenCode's action and a failed step. A step's finish is left to the
 * recordings: a finish the provider does not know names no degraded state, so its notice is the classification itself.
 */
const NOTICES: EventSource = (() => {
  const events = readOpenCodeRecording('native-turn');
  const end = events.findLastIndex((entry) => entry.event.type === 'session.execution.succeeded');
  const sessionID = record(events[end]!.event.data)!.sessionID;
  const assistantMessageID = events.map((entry) => record(entry.event.data)?.assistantMessageID).find((id) => typeof id === 'string');
  const notices: OpenCodeRecordedEvent[] = [
    { event: { type: 'tui.toast.show', data: { title: 'Plugin', message: 'Formatter missing', variant: 'warning', duration: 5000 } } },
    { event: { type: 'tui.toast.show', data: { message: 'Session shared', variant: 'info', duration: 5000 } } },
    { event: { type: 'session.status', data: { sessionID, status: { type: 'retry', attempt: 1, message: 'Rate limited', next: 1795099543191,
      action: { reason: 'provider.free-limit', provider: 'opencode', title: 'Free limit reached', message: 'Connect a provider', label: 'Connect' } } } } },
    { event: { type: 'session.step.failed', data: { sessionID, assistantMessageID, error: { type: 'provider.unavailable', message: 'Upstream closed' } } } },
  ];
  return { name: 'native-turn, with OpenCode\'s notices', recording: 'native-turn', events: [...events.slice(0, end), ...notices, ...events.slice(end)], derived: true };
})();

/** The recordings, then the copies. */
export const EVENT_SOURCES: readonly EventSource[] = [
  ...OPENCODE_RECORDINGS.map((name) => ({ name, recording: name, events: readOpenCodeRecording(name), derived: false })),
  FILE_STATUSES, PATCH_MOVE, SHELL_BACKGROUND, TODO_PRIORITIES, NOTICES, ...COMPACTIONS,
];
