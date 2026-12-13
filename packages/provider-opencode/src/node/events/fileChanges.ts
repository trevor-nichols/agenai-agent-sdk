// ------------------------------------------------------------------------------------------------
//                fileChanges.ts - What OpenCode's own evidence says a file tool changed, and OpenCode's diffs of it
// ------------------------------------------------------------------------------------------------

import { resolve } from 'node:path';

import {
  compareStringsByUnicodeCodePoint,
  type AgentFileChange,
  type AgentFileChangeKind,
  type AgentItemId,
  type AgentProviderRefs,
} from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeHeldStream, OpenCodeMirror } from '../credentialStream.js';
import type { OpenCodeDisplay } from '../displayText.js';
import type { OpenCodeDraft } from '../fittedPositions.js';
import type { OpenCodeFittedText } from '../fittedText.js';
import type { OpenCodeNative, OpenCodeRawText } from '../raw.js';
import type { OpenCodeRequestChange } from '../requests/displayMark.js';
import { OPENCODE_FILE_STATUS } from '../tolerance.js';
import type { OpenCodeEvent } from './stream.js';
import { nativeRecord, openCodeOutput, type OpenCodeTurnContext } from './types.js';

const FILE_CHANGES_MAX = 100;

/** Everything OpenCode said about one call that can name the files it changed. */
export interface OpenCodeFileEvidence {
  readonly name: OpenCodeRawText;
  readonly input?: Readonly<Record<string, OpenCodeNative | undefined>>;
  readonly toolMetadata?: Readonly<Record<string, OpenCodeNative | undefined>>;
  /** What the tool's result gave the model, OpenCode's `content` parts. */
  readonly toolContent?: OpenCodeNative;
  /** The `metadata` of the permission OpenCode asked for this call; its `files` preview what the call writes. */
  readonly filePreview?: Readonly<Record<string, OpenCodeNative | undefined>>;
  readonly workspace: string;
  readonly display: OpenCodeDisplay;
  /** What the call's stream shows, or would show, for the last of these native values, for a snapshot field mirroring them. */
  readonly mirror?: (values: readonly string[]) => OpenCodeMirror;
}

export function openCodeInputText(input: Readonly<Record<string, OpenCodeNative | undefined>> | undefined, ...keys: readonly string[]): OpenCodeRawText | undefined {
  for (const key of keys) {
    const value = input?.[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

/** Whether `path` is one the protocol carries: relative, within 500 characters, traversal- and control-free, trimmed. */
const displayable = (path: string) => path.length <= 500 && !/^[\\/]|^[A-Za-z]:[\\/]/u.test(path) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(path)
  && !/[\u0000-\u001f\u007f-\u009f]/u.test(path) && path === path.trim() && path.length > 0;

/**
 * A path as the application sees it: OpenCode's characters relative to the workspace, its credentials replaced and
 * never shown to the policy (the workspace itself is `.`), or nothing when that is no longer a path the protocol carries.
 */
export function openCodeDisplayPath(value: unknown, workspace: string, display: OpenCodeDisplay): OpenCodeFittedText | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  if (value === workspace) return display.compose`.`;
  const relative = value.startsWith(`${workspace}/`) ? value.slice(workspace.length + 1) : value;
  if (!displayable(relative)) return undefined;
  const shown = display.locator(relative as OpenCodeRawText, 500);
  return shown !== undefined && displayable(shown.text) ? shown : undefined;
}

type NativeDiff = Readonly<{ text: string; field: string }>;
type NativeChange = Readonly<{ path: unknown; kind: AgentFileChangeKind; patch?: NativeDiff }>;
type DiffEffect = Exclude<OpenCodeRequestChange['change'], 'unreadable'> | 'unchanged';
export type OpenCodeShownDiffs = Map<string, Map<string, DiffEffect>>;
type Move = Readonly<{ from: string; to: string }>;
const HUNK_KINDS: Readonly<Record<string, AgentFileChangeKind>> = Object.freeze({ Add: 'created', Update: 'modified', Delete: 'deleted' });

/**
 * A patch's files as OpenCode's parser reads them (`packages/util/src/patch.ts`): carriage returns dropped, a header
 * trimmed except inside an update, where only one at the line's start ends it. An update directly followed (past
 * `*** End of File`) by `*** Move to:` writes the destination and removes the source.
 */
function patchHunks(patch: string): Readonly<{ changes: readonly NativeChange[]; moves: readonly Move[] }> {
  const changes: NativeChange[] = [];
  const moves: Move[] = [];
  let updating = false;
  let movable: Readonly<{ at: number; from: string }> | undefined;
  for (const raw of patch.split('\n')) {
    const line = raw.trimEnd();
    if (movable && line === '*** End of File') continue;
    const to = movable && line.startsWith('*** Move to: ') ? line.slice('*** Move to: '.length).trim() : '';
    if (movable && to) {
      moves.push({ from: movable.from, to });
      changes[movable.at] = { path: to, kind: 'modified' };
    }
    movable = undefined;
    const hunk: RegExpExecArray | null = to ? null : /^\*\*\* (Add|Update|Delete) File: (.+)$/u.exec(updating ? line : line.trim());
    if (!hunk) continue;
    const path = hunk[2]!.trim();
    changes.push({ path, kind: HUNK_KINDS[hunk[1]!]! });
    updating = hunk[1] === 'Update';
    if (updating) movable = { at: changes.length - 1, from: path };
  }
  return { changes, moves };
}

/** OpenCode's `write` says which it did: `Created file successfully: <path>` or `Wrote file successfully: <path>`. */
function writeKind(content: unknown): AgentFileChangeKind {
  const text = Array.isArray(content) ? nativeRecord(content.find((part) => nativeRecord(part)?.type === 'text'))?.text : undefined;
  return typeof text !== 'string' ? 'unknown' : text.startsWith('Created file successfully: ') ? 'created'
    : text.startsWith('Wrote file successfully: ') ? 'modified' : 'unknown';
}

/** A unified diff whose header (the lines before its first hunk) names `/dev/null` as one side created or deleted the file. */
function nullSideKind(patch: string | undefined): AgentFileChangeKind {
  for (const line of patch?.split('\n') ?? []) {
    if (line.startsWith('@@')) break;
    if (/^--- \/dev\/null(?:\t.*)?\r?$/u.test(line)) return 'created';
    if (/^\+\+\+ \/dev\/null(?:\t.*)?\r?$/u.test(line)) return 'deleted';
  }
  return 'unknown';
}

/** OpenCode's `FileDiff.Info` list (`metadata.files`): each file's kind is the status it names, else its diff's `/dev/null` side. */
function filesOf(metadata: Readonly<Record<string, OpenCodeNative | undefined>> | undefined): readonly NativeChange[] | undefined {
  if (!Array.isArray(metadata?.files)) return undefined;
  return metadata.files.map((value, index) => {
    const file = nativeRecord(value);
    const key = typeof file?.patch === 'string' && file.patch ? 'patch' : 'diff';
    const patch = typeof file?.[key] === 'string' ? file[key] : undefined;
    const status = OPENCODE_FILE_STATUS.read(file?.status);
    return { path: file?.file, kind: status === 'unknown' ? nullSideKind(patch) : status, ...(patch === undefined ? {} : { patch: { text: patch, field: `metadata.files[${index}].${key}` } }) };
  });
}

/** The edit prompt uses its file diffs, then its single diff, then the patch as entered. */
function previewFiles(input: OpenCodeFileEvidence): readonly NativeChange[] | undefined {
  const files = filesOf(input.filePreview);
  if (files?.[0]?.patch !== undefined) return files;
  const diff = openCodeInputText(input.filePreview, 'diff');
  if (diff === undefined) return files;
  const path = openCodeInputText(input.filePreview, 'filepath') ?? openCodeInputText(input.input, 'path', 'filePath');
  const first = files?.[0];
  const kind = nullSideKind(diff);
  return [{ path: first?.path ?? path, kind: first?.kind ?? (kind === 'unknown' && input.name === 'edit' ? 'modified' : kind), patch: { text: diff, field: 'metadata.diff' } },
    ...files?.slice(1) ?? []];
}

/**
 * The call's files from OpenCode's own result (`metadata.files`), else its permission's preview of them, else its patch,
 * else its one path, which only `edit` (it never creates) says it modified. A `write`'s result says whether it created
 * the file. OpenCode names a moved file only by its destination, `modified`: the patch's moves make that a rename and
 * add the source's removal.
 */
function nativeChanges(input: OpenCodeFileEvidence): Readonly<{ changes: readonly NativeChange[]; reported: boolean; patch?: string }> {
  const patch = openCodeInputText(input.input, 'patchText', 'patch');
  const hunks = patch === undefined ? undefined : patchHunks(patch);
  const written = input.name === 'write' ? writeKind(input.toolContent) : 'unknown';
  const preview = previewFiles(input)?.map((change) => (written === 'unknown' ? change : { ...change, kind: written }));
  const files = filesOf(input.toolMetadata) ?? preview;
  const native: NativeChange[] = [...files ?? hunks?.changes
    ?? [{ path: openCodeInputText(input.input, 'path', 'filePath', 'file'), kind: input.name === 'edit' ? 'modified' : written }]];
  const resolved = (path: unknown) => (typeof path === 'string' ? resolve(input.workspace, path) : undefined);
  for (const { from, to } of hunks?.moves ?? []) {
    if (resolved(from) === resolved(to)) continue;
    const destination = native.findIndex((change) => resolved(change.path) === resolved(to));
    if (destination < 0) continue;
    if (native[destination]!.kind === 'modified') native[destination] = { ...native[destination]!, kind: 'renamed' };
    native.push({ path: from, kind: 'deleted' });
  }
  return { changes: native, reported: files !== undefined, ...(hunks?.changes.length ? { patch } : {}) };
}

export function openCodeFileChanges(input: OpenCodeFileEvidence): Readonly<{ changes: readonly OpenCodeDraft<AgentFileChange>[]; truncated: boolean }> {
  const byPath = new Map<string, Readonly<{ path: OpenCodeFittedText; changeKind: AgentFileChangeKind }>>();
  for (const change of nativeChanges(input).changes) {
    const path = openCodeDisplayPath(change.path, input.workspace, input.display);
    if (path !== undefined && !byPath.has(path.text)) byPath.set(path.text, { path, changeKind: change.kind });
  }
  const sorted = [...byPath.values()].sort((left, right) => compareStringsByUnicodeCodePoint(left.path.text, right.path.text));
  return { changes: sorted.slice(0, FILE_CHANGES_MAX), truncated: sorted.length > FILE_CHANGES_MAX };
}

/** Native diffs, keyed by file for deduplication across approval and completion. */
function openCodeFileDiffs(input: OpenCodeFileEvidence): ReadonlyMap<string, NativeDiff> {
  const { changes, reported, patch } = nativeChanges(input);
  const diffs = new Map<string, NativeDiff>();
  for (const change of changes) {
    const key = typeof change.path === 'string' ? resolve(input.workspace, change.path) : '';
    if (change.patch !== undefined && !diffs.has(key)) diffs.set(key, change.patch);
  }
  if (diffs.size === 0 && !reported && patch !== undefined) {
    const path = changes.length === 1 ? changes[0]?.path : undefined;
    diffs.set(typeof path === 'string' ? resolve(input.workspace, path) : '', { text: patch, field: 'input.patchText' });
  }
  return diffs;
}

/** OpenCode's diff for each file, before the approval or completion, only once per file and native revision. */
export function openCodeFileDiffOutputs(input: OpenCodeFileEvidence & {
  readonly context: OpenCodeTurnContext;
  readonly occurredAt: string;
  readonly itemId: AgentItemId;
  readonly providerRefs: AgentProviderRefs;
  readonly shown: OpenCodeShownDiffs;
  /** The item's `file_change_output` stream, each diff a whole value on it. */
  readonly stream: OpenCodeHeldStream;
  readonly changes?: OpenCodeRequestChange[];
  readonly native?: OpenCodeEvent;
}): readonly AgentProviderOutput[] {
  const outputs: AgentProviderOutput[] = [];
  const { credentials } = input.display;
  for (const [path, { text, field }] of openCodeFileDiffs(input)) {
    const previous = input.shown.get(path) ?? new Map<string, DiffEffect>();
    const seen = previous.get(text);
    const guarded = seen === undefined ? credentials.value(input.stream, text) : undefined;
    const chunks = guarded === undefined ? [] : input.display.chunks(guarded, 'content.file_change');
    const effect = seen ?? openCodePreviewEffect(input.display, guarded!, chunks);
    if (effect !== 'unchanged') input.changes?.push({ part: field, change: effect });
    previous.set(text, effect);
    input.shown.set(path, previous);
    for (const delta of chunks) {
      outputs.push(openCodeOutput(input.context, input.occurredAt, {
        type: 'content.delta', providerRefs: input.providerRefs, payload: { itemId: input.itemId, streamKind: 'file_change_output', delta },
      }, input.native));
    }
  }
  return outputs;
}

export function openCodePreviewEffect(display: OpenCodeDisplay, value: OpenCodeFittedText, chunks: readonly OpenCodeFittedText[]): DiffEffect {
  if (chunks.map(({ text }) => text).join('') === display.credentials.recheck(value).text) return 'unchanged';
  return chunks.length ? 'altered' : 'hidden';
}
