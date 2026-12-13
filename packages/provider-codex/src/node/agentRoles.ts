// ------------------------------------------------------------------------------------------------
//                agentRoles.ts - Whether Codex has agent role files, configuration layers config/read never reports - Dependencies: pluginServers
// ------------------------------------------------------------------------------------------------

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { codexAbortable } from './pluginServers.js';
import { codexProjectFolders, codexProjectRootMarkers } from './projectFolders.js';

/** The directory entries the provider looks through, at most, across every `agents` folder. */
const MAX_ROLE_ENTRIES = 256;

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export interface CodexAgentRoleFiles {
  /** Whether a role names a `config_file`, or a layer's `agents` folder holds a `*.toml`. */
  readonly found: boolean;
  /** Whether an `agents` folder was there that the provider could not look through whole. */
  readonly unread: boolean;
}

/**
 * Codex loads each agent role file as a configuration layer for the subagents of its role: a declared role's
 * `config_file`, and every `*.toml` under the `agents` folder of the system, user and project layers.
 */
export async function findCodexAgentRoleFiles(config: Readonly<Record<string, unknown>>, codexHome: string, cwd: string | undefined,
  signal: AbortSignal): Promise<CodexAgentRoleFiles> {
  const declared = Object.values(record(config.agents)).some((role) => typeof record(role).config_file === 'string');
  const markers = codexProjectRootMarkers(config.project_root_markers);
  const folders = ['/etc/codex', codexHome, ...cwd === undefined ? [] : await codexProjectFolders(cwd, markers, signal)];
  const pending = [...new Set(folders)].map((folder) => join(folder, 'agents'));
  let entries = 0;
  let unread = false;
  while (pending.length > 0) {
    const directory = pending.pop()!;
    const listed = await codexAbortable(readdir(directory, { withFileTypes: true }), signal).catch((error: unknown) => {
      if (signal.aborted) throw error;
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) unread = true;
      return [];
    });
    entries += listed.length;
    if (entries > MAX_ROLE_ENTRIES) return { found: declared || listed.some((entry) => entry.name.endsWith('.toml')), unread: true };
    // Codex follows a symlinked role file or folder, so each link is judged by what it points at.
    const kinds = await Promise.all(listed.map(async (entry) => !entry.isSymbolicLink() ? entry
      : await codexAbortable(stat(join(directory, entry.name)), signal).catch((error: unknown) => {
        if (signal.aborted) throw error;
        return undefined;
      })));
    if (listed.some((entry, index) => kinds[index]?.isFile() && entry.name.endsWith('.toml'))) return { found: true, unread };
    pending.push(...listed.filter((_entry, index) => kinds[index]?.isDirectory()).map((entry) => join(directory, entry.name)));
  }
  return { found: declared, unread };
}
