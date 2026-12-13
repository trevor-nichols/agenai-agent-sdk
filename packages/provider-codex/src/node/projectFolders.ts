import { stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { codexAbortable } from './pluginServers.js';

export function codexProjectRootMarkers(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((marker) => typeof marker === 'string') ? value : undefined;
}

async function codexProjectMarker(directory: string, marker: string, signal: AbortSignal): Promise<boolean> {
  const path = resolve(directory, marker);
  try {
    const type = await codexAbortable(stat(path), signal);
    if (marker === '.git' && type.isDirectory()) await codexAbortable(stat(join(path, 'HEAD')), signal);
    return true;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

/** The project layers between the nearest native marker and cwd, or cwd alone when there is none. */
export async function codexProjectFolders(cwd: string, markers: readonly string[] = ['.git'], signal: AbortSignal): Promise<string[]> {
  if (markers.length === 0) return [join(cwd, '.codex')];
  const ancestors: string[] = [];
  for (let directory = cwd; ; directory = dirname(directory)) {
    signal.throwIfAborted();
    ancestors.push(directory);
    for (const marker of markers) {
      if (await codexProjectMarker(directory, marker, signal)) return ancestors.map((folder) => join(folder, '.codex'));
    }
    if (dirname(directory) === directory) return [join(cwd, '.codex')];
  }
}
