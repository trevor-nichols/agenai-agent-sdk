// ------------------------------------------------------------------------------------------------
//                fixtures.ts - Recorded Claude Code sessions shipped with the package
// ------------------------------------------------------------------------------------------------

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { ClaudeCodeSdkFixture } from './scriptedSdk.js';

export const CLAUDE_CODE_FIXTURE_RELEASE = 'claude-code-2.1.328';

function fixtureRoot(): string {
  return fileURLToPath(new URL(`../../fixtures/${CLAUDE_CODE_FIXTURE_RELEASE}/`, import.meta.url));
}

/** One recorded SDK session by scenario name, for example `native-turn` or `subagents`. */
export function loadClaudeCodeFixture(scenario: string): ClaudeCodeSdkFixture {
  if (!/^[a-z0-9-]+$/u.test(scenario)) throw new TypeError('Fixture names are lowercase words joined by hyphens.');
  return JSON.parse(readFileSync(`${fixtureRoot()}sdk/${scenario}.json`, 'utf8')) as ClaudeCodeSdkFixture;
}

export function listClaudeCodeFixtures(): readonly string[] {
  return readdirSync(`${fixtureRoot()}sdk`).filter((file) => file.endsWith('.json')).map((file) => file.slice(0, -5)).sort();
}

/** CLI evidence: versions, help texts and `auth status --json` shapes. */
export function loadClaudeCodeCliProbes(): Readonly<Record<string, unknown>> {
  return JSON.parse(readFileSync(`${fixtureRoot()}cli/probes.json`, 'utf8')) as Readonly<Record<string, unknown>>;
}
