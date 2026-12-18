// ------------------------------------------------------------------------------------------------
//                fileAccess.ts - The file reads of one Claude Code process's configuration, kept for every later run
// ------------------------------------------------------------------------------------------------
// Every read the credential readers make of the file system (a bounded file read, a directory's entries, a stat, a real path,
// a bundle's manifest) goes through one operation. Outside a record it reads the file system. A file pass reads it and keeps each
// distinct result in the process's record; every other run of the reader replays the record with no I/O, so what a completed read
// found stays available to every later run. A path read more than once keeps every version it was found in: a replay runs once for
// each, the n-th run seeing each read's n-th version (else its last), so each version is judged with its own declarations and what
// any of them protects is kept. A read nothing has kept is missing: the run counts every such miss, and what it decides waits. Every
// result the record keeps, a read's first or another version of it, is told to whoever listens (the process's report reader).
// Header-only drop-ins have a separate lifetime in processInputs.ts. Only their current policy matters.

import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';

/** One process's reads: each one's distinct results in order, how many there are, and who hears of a new one. */
type Kept = Readonly<{ observations: Map<string, unknown[]>; listeners: Set<() => void>; count: { results: number } }>;
type Mode = Readonly<{ kind: 'record'; kept: Kept }>
  | Readonly<{ kind: 'replay'; kept: Kept; version: number; missing: Set<string>; misses: { count: number } }>;

const mode = new AsyncLocalStorage<Mode | undefined>();

/** A result the record keeps, unless it holds the same already; whoever listens hears of it. */
function keep(kept: Kept, key: string, result: unknown): void {
  const observed = kept.observations.get(key);
  if (observed?.some((earlier) => isDeepStrictEqual(earlier, result))) return;
  if (observed) observed.push(result);
  else kept.observations.set(key, [result]);
  kept.count.results += 1;
  for (const listener of [...kept.listeners]) listener();
}

/** One file-system operation (`key` names it and its path): read by `real`, kept in a record, or replayed; `missing` when not kept. */
export async function claudeCodeFileOperation<Result>(key: string, real: () => Promise<Result>, missing: Result): Promise<Result> {
  const current = mode.getStore();
  if (current?.kind === 'replay') {
    const observed = current.kept.observations.get(key);
    if (observed) return observed[Math.min(current.version, observed.length - 1)] as Result;
    current.missing.add(key);
    current.misses.count += 1;
    return missing;
  }
  const result = await real();
  if (current?.kind === 'record') keep(current.kept, key, result);
  return result;
}

/**
 * How many times the current replay has found a read missing, the same read again included (none outside a replay): a reader
 * compares it around one dependency's reads, which it may repeat from another check.
 */
export const claudeCodeFilesMissing = (): number => {
  const current = mode.getStore();
  return current?.kind === 'replay' ? current.misses.count : 0;
};

/** Whether the current run replays a record (no I/O). */
export const claudeCodeFilesReplaying = (): boolean => mode.getStore()?.kind === 'replay';

/** Header-only policy has its own ordered observations. A replay must never escape to real I/O. */
export function claudeCodePolicyRead(read: () => Promise<void>): Promise<void> {
  // Scope the empty store to this scan. On Node 22, exit() re-enables async hooks after
  // starting the read, which can throw under a modified host and orphan the read's promise.
  return claudeCodeFilesReplaying() ? Promise.resolve() : mode.run(undefined, read);
}

/** Whether `path` is among the reads the current replay found missing. */
export const claudeCodeFileMissing = (path: string): boolean => {
  const current = mode.getStore();
  return current?.kind === 'replay' && [...current.missing].some((key) => key.endsWith(`\0${path}`));
};

/** What one process's reads of its configuration have found, kept for every later run. */
export interface ClaudeCodeFileRecord {
  /** Runs `read` against the file system, keeping every distinct result. */
  record<Result>(read: () => Promise<Result>): Promise<Result>;
  /** Runs `read` against what was kept, with no I/O: once for each version a read was found in, in order. */
  replay<Result>(read: () => Promise<Result>): Promise<readonly Result[]>;
  /** Calls `listener` whenever a read adds a result, a read's first or another version of it; returns its removal. */
  listen(listener: () => void): () => void;
  /** How many results the record has kept: it grows with each one a read adds. */
  size(): number;
}

export function claudeCodeFileRecord(): ClaudeCodeFileRecord {
  const kept: Kept = { observations: new Map(), listeners: new Set(), count: { results: 0 } };
  return Object.freeze({
    record: <Result>(read: () => Promise<Result>) => mode.run({ kind: 'record', kept }, read),
    replay: async <Result>(read: () => Promise<Result>) => {
      const versions = Math.max(1, ...[...kept.observations.values()].map((observed) => observed.length));
      const results: Result[] = [];
      for (let version = 0; version < versions; version += 1) {
        results.push(await mode.run({ kind: 'replay', kept, version, missing: new Set<string>(), misses: { count: 0 } }, read));
      }
      return results;
    },
    listen: (listener: () => void) => {
      kept.listeners.add(listener);
      return () => { kept.listeners.delete(listener); };
    },
    size: () => kept.count.results,
  });
}
