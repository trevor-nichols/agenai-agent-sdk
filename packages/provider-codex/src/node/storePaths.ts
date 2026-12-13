// ------------------------------------------------------------------------------------------------
//                storePaths.ts - A store path as Codex and its libraries resolve it - Dependencies: none
// ------------------------------------------------------------------------------------------------

import { isAbsolute, join, resolve } from 'node:path';

/**
 * `path` as the process that reads it resolves it: `~` and `~/…` in the home Codex was given, and a relative path in
 * the working directory Codex runs in, for AWS and the provider’s workload paths.
 */
export function codexStorePath(path: string, env: Readonly<Record<string, string | undefined>>, cwd: string | undefined): string {
  const trimmed = path.trim();
  const expanded = trimmed === '~' || trimmed.startsWith('~/') ? join(env.HOME ?? '', trimmed.slice(1)) : trimmed;
  return isAbsolute(expanded) || cwd === undefined ? expanded : resolve(cwd, expanded);
}

/** Python open() takes the path literally, including trailing spaces, separators and symlink-relative .. segments. */
export function codexPythonOpenPath(path: string, cwd: string | undefined): string {
  return isAbsolute(path) || cwd === undefined ? path : cwd + '/' + path;
}
