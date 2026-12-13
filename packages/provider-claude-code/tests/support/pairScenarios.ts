// ------------------------------------------------------------------------------------------------
//                pairScenarios.ts - One configured-client pairing case, before Claude Code reports what it loaded
// ------------------------------------------------------------------------------------------------
// A scenario names files under the home (the store, the global config, plugin records), under its own directory (which the
// environment and plugin records may name), and under the session's root (a project tree), the session opening in
// `project/app`. It runs twice: on Claude's stderr before the handshake (real SDK, scripted peer, failed status), and in a fresh
// turn after a failed status read. Each hidden spelling must be replaced whole, everything shown must be published as it is.

import { realpath } from 'node:fs/promises';
import test from 'node:test';

import type { ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';

import { writeFiles } from './ambientTurns.js';
import { temporaryDirectory } from './harness.js';
import { assertSpellings, assertStartupStderr, FAILED_STATUS } from './tokenRequestStores.js';

export const SESSION_CWD = 'project/app';

export interface PairScenario {
  /** Files under the home, given the session's real working directory and the scenario's own directory. */
  readonly home?: (cwd: string, own: string) => Record<string, unknown>;
  readonly own?: Record<string, unknown>;
  readonly project?: Record<string, unknown>;
  readonly env?: (own: string) => Record<string, string>;
  readonly options?: (own: string) => Partial<ClaudeCodeProviderOptions>;
  readonly hidden: readonly string[];
  readonly shown: readonly string[];
}

export function pairTests(name: string, scenario: () => Promise<PairScenario>): void {
  test(`${name}: replaced on Claude's stderr before the handshake`, { timeout: 60_000 }, async (t) => {
    const own = await realpath(await temporaryDirectory(t));
    const { home, project, env, options, hidden, shown, own: files } = await scenario();
    await writeFiles(own, files ?? {});
    await assertStartupStderr(t, (cwd) => ({ ...project, ...home?.(cwd, own) }), { ...options?.(own), env: env?.(own) ?? {} }, hidden, shown, 'startup',
      SESSION_CWD);
  });
  test(`${name}: replaced in a fresh turn after a failed status read`, { timeout: 60_000 }, async (t) => {
    const [own, homeDirectory] = await Promise.all([temporaryDirectory(t).then((path) => realpath(path)), temporaryDirectory(t)]);
    const { home, project, env, options, hidden, shown, own: files } = await scenario();
    await writeFiles(own, files ?? {});
    await assertSpellings(t, homeDirectory, 'turn', hidden, shown, {
      sdk: FAILED_STATUS, cwd: SESSION_CWD, ...(project ? { project } : {}), prepare: (cwd) => writeFiles(homeDirectory, home?.(cwd, own) ?? {}),
    }, options?.(own) ?? {}, env?.(own) ?? {});
  });
}
