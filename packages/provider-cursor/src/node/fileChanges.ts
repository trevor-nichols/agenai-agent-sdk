// ------------------------------------------------------------------------------------------------
//                fileChanges.ts - File effects and content reported by Cursor tools
// ------------------------------------------------------------------------------------------------

import { compareStringsByUnicodeCodePoint, type AgentFileChangeKind, type AgentFileChange, type AgentFileChangeDetails } from '@agen-ai/agent-protocol';
import { string } from './native.js';
import type { CursorPublishedText } from './textGuard.js';

type CursorFileChange = Omit<AgentFileChange, 'path'> & { path: CursorPublishedText };

function patchPath(line: string) {
  const path = line.split('\t', 1)[0] ?? '';
  return path === '/dev/null' ? path : path.replace(/^[ab]\//u, '');
}

function diffEffect(diff: string) {
  const header = diff.split(/^@@/mu, 1)[0] ?? '';
  const patch = /^--- ([^\r\n]+)\r?\n\+\+\+ ([^\r\n]+)$/mu.exec(header);
  const from = /^rename from (.*)\r?$/mu.exec(header)?.[1];
  const to = /^rename to (.*)\r?$/mu.exec(header)?.[1];
  if (from && to) return { kind: 'renamed' as const, paths: [from, to] };
  if (!patch) return undefined;
  const oldPath = patchPath(patch[1]!);
  const newPath = patchPath(patch[2]!);
  if (oldPath === '/dev/null') return { kind: 'created' as const, paths: [newPath] };
  if (newPath === '/dev/null') return { kind: 'deleted' as const, paths: [oldPath] };
  return { kind: oldPath === newPath ? 'modified' as const : 'renamed' as const, paths: [oldPath, newPath] };
}

export function fileObservation(
  kind: string, args: Readonly<Record<string, unknown>>, outcome: Readonly<Record<string, unknown>>,
  successful: boolean, relativePath: (value: unknown) => CursorPublishedText | undefined, addSummary: (value: string) => void,
  addPathSummary: (value: unknown) => void,
): (Omit<AgentFileChangeDetails, 'changes'> & { changes: CursorFileChange[] }) | undefined {
  const diff = string(outcome.diffString);
  const evidence = successful && diff ? diffEffect(diff) : undefined;
  const effect: AgentFileChangeKind = evidence ? evidence.kind : !successful ? 'unknown'
    : kind === 'delete' ? 'deleted'
      : kind === 'edit' && typeof outcome.linesRemoved === 'number' && outcome.linesRemoved > 0 ? 'modified' : 'unknown';
  const paths = [args.path, kind === 'write' ? outcome.path : undefined];
  if (effect === 'renamed' || !paths.some((path) => typeof path === 'string')) paths.push(...(evidence?.paths ?? []));
  const projected = new Map([...new Set(paths)].flatMap((value) => {
    const path = relativePath(value);
    if (typeof value === 'string' && (path === undefined || /^(?:[\\/]|[A-Za-z]:[\\/])/u.test(value))) addPathSummary(value);
    return path === undefined ? [] : [[path.text, path] as const];
  }));
  const ordered = [...projected.keys()].sort(compareStringsByUnicodeCodePoint);
  for (const [name, value] of [
    ['Lines added', outcome.linesAdded], ['Lines removed', outcome.linesRemoved],
    ['Lines written', outcome.linesCreated], ['File size', outcome.fileSize],
  ]) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) addSummary(`${name}: ${value}`);
  }
  if (typeof args.returnFileContentAfterWrite === 'boolean') {
    addSummary(`Return file content after writing: ${args.returnFileContentAfterWrite}`);
  }
  if (!ordered.length) return undefined;
  return {
    changes: ordered.slice(0, 6).map((path) => ({ path: projected.get(path)!, changeKind: effect })),
    ...(ordered.length > 6 ? { truncated: true } : {}),
  };
}

export function fileOutput(args: Readonly<Record<string, unknown>>, outcome: Readonly<Record<string, unknown>>) {
  return [...new Set([args.fileText, outcome.fileContentAfterWrite, outcome.diffString]
    .filter((value): value is string => typeof value === 'string' && value.length > 0))];
}
