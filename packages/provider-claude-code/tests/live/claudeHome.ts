// ------------------------------------------------------------------------------------------------
//                claudeHome.ts - What a logged-in live run leaves in the owner's Claude Code home, removed
// ------------------------------------------------------------------------------------------------
// The logged-in route runs against the owner's own `~/.claude` and `~/.claude.json`. Before the run the
// entries two levels deep are listed by name; afterwards only new entries named by the run's own session
// ids or its throwaway workspace are removed (a transcript directory, a per-session directory), along
// with a project entry or prompt-history line for that workspace. Anything else new (the owner's own
// sessions) is counted, never touched.

import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOME = join(homedir(), '.claude');
const GLOBAL = join(homedir(), '.claude.json');
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;

/** Entries under `~/.claude`, two levels deep, by relative name. */
export async function claudeHomeEntries(): Promise<Set<string>> {
  const entries = new Set<string>();
  for (const top of await readdir(HOME).catch(() => [] as string[])) {
    entries.add(top);
    if (!(await stat(join(HOME, top)).catch(() => undefined))?.isDirectory()) continue;
    for (const child of await readdir(join(HOME, top)).catch(() => [] as string[])) entries.add(`${top}/${child}`);
  }
  return entries;
}

async function projectKeys(): Promise<Set<string>> {
  try { return new Set(Object.keys((JSON.parse(await readFile(GLOBAL, 'utf8')) as { projects?: object }).projects ?? {})); } catch { return new Set(); }
}

export interface ClaudeHomeBefore {
  readonly entries: Set<string>;
  readonly projects: Set<string>;
}

export async function claudeHomeBefore(): Promise<ClaudeHomeBefore> {
  return { entries: await claudeHomeEntries(), projects: await projectKeys() };
}

/** Every Claude session id a run's public values name. */
export const sessionIdsIn = (...values: readonly unknown[]): Set<string> =>
  new Set(values.flatMap((value) => JSON.stringify(value ?? null).match(UUID) ?? []).map((id) => id.toLowerCase()));

/** Removes what the run created; returns what was removed and how many other new entries were left alone. */
export async function removeRunTraces(before: ClaudeHomeBefore, ids: ReadonlySet<string>, workspaces: readonly string[]) {
  const slugs = workspaces.map((workspace) => workspace.replace(/[^A-Za-z0-9]/gu, '-'));
  const ours = (name: string) => [...ids].some((id) => name.toLowerCase().includes(id)) || slugs.some((slug) => name.includes(slug));
  const created = [...await claudeHomeEntries()].filter((name) => !before.entries.has(name));
  const removed = created.filter(ours).sort((a, b) => b.length - a.length);
  for (const name of removed) await rm(join(HOME, name), { recursive: true, force: true });
  const foreign = created.filter((name) => !ours(name) && !removed.some((entry) => name.startsWith(`${entry}/`))).length;
  // A project entry for the throwaway workspace, re-read just before the write so nothing else in the file changes.
  const added = workspaces.filter((workspace) => !before.projects.has(workspace));
  const global = await readFile(GLOBAL, 'utf8').catch(() => undefined);
  if (global !== undefined) {
    const parsed = JSON.parse(global) as { projects?: Record<string, unknown> };
    const stale = added.filter((workspace) => parsed.projects && Object.hasOwn(parsed.projects, workspace));
    if (stale.length > 0) {
      for (const workspace of stale) delete parsed.projects![workspace];
      const mode = (await stat(GLOBAL)).mode & 0o777;
      await writeFile(`${GLOBAL}.agen-ai-live`, `${JSON.stringify(parsed, null, 2)}\n`, { mode });
      await rename(`${GLOBAL}.agen-ai-live`, GLOBAL);
      removed.push(...stale.map((workspace) => `~/.claude.json projects[${workspace}]`));
    }
  }
  const history = join(HOME, 'history.jsonl');
  const lines = await readFile(history, 'utf8').catch(() => undefined);
  if (lines !== undefined && workspaces.some((workspace) => lines.includes(workspace))) {
    const kept = lines.split('\n').filter((line) => !workspaces.some((workspace) => line.includes(workspace)));
    await writeFile(history, kept.join('\n'));
    removed.push('history.jsonl lines for the workspace');
  }
  return { removed, foreign };
}

/** What of the run is still there: entries named by its ids or workspace, its project entry, its history lines. */
export async function remainingTraces(ids: ReadonlySet<string>, workspaces: readonly string[]): Promise<string[]> {
  const slugs = workspaces.map((workspace) => workspace.replace(/[^A-Za-z0-9]/gu, '-'));
  const left = [...await claudeHomeEntries()].filter((name) => [...ids].some((id) => name.toLowerCase().includes(id)) || slugs.some((slug) => name.includes(slug)));
  const projects = await projectKeys();
  left.push(...workspaces.filter((workspace) => projects.has(workspace)).map((workspace) => `~/.claude.json projects[${workspace}]`));
  const lines = await readFile(join(HOME, 'history.jsonl'), 'utf8').catch(() => '');
  if (workspaces.some((workspace) => lines.includes(workspace))) left.push('history.jsonl');
  return left;
}
