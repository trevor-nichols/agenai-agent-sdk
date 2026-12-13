// ------------------------------------------------------------------------------------------------
//                ownership.ts - One login or sign-out at a time per Claude Code config home
// ------------------------------------------------------------------------------------------------
// Process-wide, so two instances that share a home (directly or through a symlink) never change its
// sign-in at the same time.

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const claimedHomes = new Map<string, symbol>();

function canonicalPath(path: string): string {
  const missing: string[] = [];
  for (let current = path; ;) {
    try {
      return join(realpathSync(current), ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/** CLAUDE_CONFIG_DIR when set, otherwise `$HOME/.claude`, resolved through symlinks. */
export function claudeCodeHomeKey(input: {
  readonly configDir?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
}): string {
  const home = input.configDir === undefined
    ? join(input.env.HOME ?? homedir(), '.claude')
    : resolve(input.cwd, input.configDir);
  return canonicalPath(resolve(input.cwd, home));
}

/** The release function, or undefined while another login or sign-out holds the home. */
export function claimClaudeCodeHome(key: string): (() => void) | undefined {
  if (claimedHomes.has(key)) return undefined;
  const token = Symbol(key);
  claimedHomes.set(key, token);
  return () => {
    if (claimedHomes.get(key) === token) claimedHomes.delete(key);
  };
}
