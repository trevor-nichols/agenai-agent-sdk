// ------------------------------------------------------------------------------------------------
//                homeLayout.ts - Codex home resolution for credentials and harness logs
// ------------------------------------------------------------------------------------------------

import { homedir } from 'node:os';
import { join } from 'node:path';

/** `api_key` logs Codex in with an in-memory key; `chatgpt` uses whatever login Codex's home holds. */
export type CodexAuthMode = 'chatgpt' | 'api_key';

/** Codex's home: `CODEX_HOME` in the child environment, else `~/.codex` (Codex's own default). */
export function resolveCodexHome(env: NodeJS.ProcessEnv, text: (value: string) => string = (value) => value): string {
  const configured = env.CODEX_HOME?.trim();
  return configured ? text(configured) : join(text(env.HOME?.trim() || homedir()), '.codex');
}

/** Codex writes its logs to `log_dir`, which defaults to `$CODEX_HOME/log`. */
export function codexHarnessLogs(env: NodeJS.ProcessEnv, logDirectory: string | undefined, guard: (text: string) => string): readonly string[] {
  return [guard(logDirectory ?? join(resolveCodexHome(env, guard), 'log'))];
}
