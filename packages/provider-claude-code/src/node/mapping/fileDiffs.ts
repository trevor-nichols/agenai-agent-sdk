// ------------------------------------------------------------------------------------------------
//                fileDiffs.ts - A file tool's proposal and Claude's own diff, as provider text and native values
// ------------------------------------------------------------------------------------------------
// Each native string a rendering embeds (a path, a Write's content, an edit's old and new text, a cell's
// source, each structuredPatch line) is one native value, its lines segments of it; headers, line
// prefixes and the newline that ends a line without its own are provider text (D56).

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import type { ClaudeCodeTextPiece } from '../credentials.js';
import { nativeArray, nativeRecord, nativeString } from '../sdk/contracts.js';
import { claudeCodeChangeKind, claudeCodeRelativePath, type ClaudeCodeToolUse } from './tools.js';

export type ClaudeCodeRendering = readonly ClaudeCodeTextPiece[];

export const claudeCodeRenderedText = (rendering: ClaudeCodeRendering): string => rendering.map((piece) => piece.text).join('');

const provider = (text: string): ClaudeCodeTextPiece => ({ text });

/** `text`'s lines, each after `prefix`: the value's own newlines stay in it, a missing final one is provider text. */
function lines(prefix: string, text: string, value: string): ClaudeCodeTextPiece[] {
  return (text.match(/[^\n]*\n|[^\n]+$/gu) ?? []).flatMap((line) => [provider(prefix), { text: line, value },
    ...(line.endsWith('\n') ? [] : [provider('\n')])]);
}

function header(before: string | undefined, path: string): ClaudeCodeTextPiece[] {
  return [provider('--- '), ...(before === undefined ? [provider('/dev/null')] : [provider('a/'), { text: path, value: 'path:a' }]),
    provider('\n+++ b/'), { text: path, value: 'path:b' }, provider('\n')];
}

/** A created file's diff, Claude's way: its whole content added, a missing final newline marked. */
function createdFileDiff(path: string, content: string): ClaudeCodeRendering {
  const count = (content.match(/[^\n]*\n|[^\n]+$/gu) ?? []).length;
  return [...header(undefined, path), provider(`@@ -0,0 +1,${count} @@\n`), ...lines('+', content, 'content'),
    ...(content.endsWith('\n') ? [] : [provider('\\ No newline at end of file\n')])];
}

/** Claude's own diff for a file tool: its structuredPatch hunks, or a created file's recorded content. */
export function claudeCodeFileDiff(toolUse: ClaudeCodeToolUse, result: unknown, cwd: string): ClaudeCodeRendering | undefined {
  const output = nativeRecord(result);
  const raw = nativeString(output.filePath) ?? nativeString(output.notebook_path) ?? nativeString(output.notebookPath)
    ?? nativeString(toolUse.input.file_path) ?? nativeString(toolUse.input.notebook_path);
  const kind = claudeCodeChangeKind(result);
  const path = raw === undefined ? undefined : claudeCodeRelativePath(raw, cwd);
  if (!path || kind === 'unknown') return undefined;
  const hunks = nativeArray(output.structuredPatch).map(nativeRecord).filter((hunk) => Array.isArray(hunk.lines));
  const created = kind === 'created';
  if (hunks.length > 0) {
    return [...header(created ? undefined : path, path), ...hunks.flatMap((hunk, index) => [
      provider(`@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@\n`),
      ...nativeArray(hunk.lines).flatMap((line, at) => [{ text: String(line), value: `line:${index}:${at}` }, provider('\n')]),
    ])];
  }
  const content = nativeString(output.content);
  if (!created || content === undefined) return undefined;
  return createdFileDiff(path, content);
}

/**
 * The change a file tool's input proposes, before Claude runs it or asks about it: a new file's content as
 * Claude's own create diff, an existing file's whole new content, an edit's old and new text, a notebook
 * cell's new source. Positions are not in the input, so a proposed edit's hunk names no line numbers.
 */
export function claudeCodeProposedFileDiff(toolUse: ClaudeCodeToolUse, cwd: string): ClaudeCodeRendering | undefined {
  const input = toolUse.input;
  const raw = nativeString(input.file_path) ?? nativeString(input.notebook_path);
  if (raw === undefined) return undefined;
  const relative = claudeCodeRelativePath(raw, cwd);
  const path = relative ?? raw;
  if (toolUse.name === 'Write') {
    const content = nativeString(input.content);
    if (content === undefined) return undefined;
    return !relative || existsSync(resolve(cwd, raw))
      ? [...header(path, path), provider('@@ Claude\'s proposed content @@\n'), ...lines('+', content, 'content')]
      : createdFileDiff(path, content);
  }
  if (toolUse.name === 'Edit' || toolUse.name === 'MultiEdit') {
    const hunks = (toolUse.name === 'MultiEdit' ? nativeArray(input.edits).map(nativeRecord) : [input]).flatMap((edit, index) => {
      const before = nativeString(edit.old_string);
      const after = nativeString(edit.new_string);
      return before === undefined || after === undefined ? []
        : [provider(`@@ Claude's proposed edit${edit.replace_all === true ? ' of every occurrence' : ''} @@\n`),
          ...lines('-', before, `old:${index}`), ...lines('+', after, `new:${index}`)];
    });
    return hunks.length > 0 ? [...header(path, path), ...hunks] : undefined;
  }
  if (toolUse.name === 'NotebookEdit') {
    const mode = nativeString(input.edit_mode);
    const cell = nativeString(input.cell_id);
    return [...header(path, path), provider('@@ Claude\'s proposed '), mode === undefined ? provider('replace') : { text: mode, value: 'mode' },
      provider(' of '), ...(cell === undefined ? [provider('a cell')] : [provider('cell '), { text: cell, value: 'cell' }]), provider(' @@\n'),
      ...(mode === 'delete' ? [] : lines('+', nativeString(input.new_source) ?? '', 'source'))];
  }
  return undefined;
}
