// ------------------------------------------------------------------------------------------------
//                codexReleases.ts - The Codex releases this package recorded, each in `releases/<version>/` beside the others - Dependencies: node:fs
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

/**
 * Every recorded release, oldest first. The provider runs any release and pins none: these are the evidence its mapping
 * and the drift checks rest on, and an installed release with no record is drift the checks report.
 */
export const CODEX_RECORDED_RELEASES = ['0.167.2', '0.172.0'] as const;
export type CodexRecordedRelease = (typeof CODEX_RECORDED_RELEASES)[number];
export const CODEX_NEWEST_RECORDED_RELEASE: CodexRecordedRelease = CODEX_RECORDED_RELEASES.at(-1)!;

/** `name` in the record of `release`. */
export const codexReleaseFile = (release: string, name: string) => new URL(`./releases/${release}/${name}`, import.meta.url);

export function readCodexRelease<Value = unknown>(release: string, name: string): Value {
  return JSON.parse(readFileSync(codexReleaseFile(release, name), 'utf8')) as Value;
}

/** The release a `codex --version` line names (`codex-cli 0.172.0`). */
export function codexReleaseOf(version: string): string {
  return /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u.exec(version)?.[1] ?? version.trim();
}

export function codexReleaseRecorded(release: string): release is CodexRecordedRelease {
  return (CODEX_RECORDED_RELEASES as readonly string[]).includes(release);
}

/**
 * The installed release's own record: its release when recorded, else the drift every check reports, against the
 * newest record, without the provider failing at run time.
 */
export function codexInstalledRecord(version: string): Readonly<{ release: string; recorded: boolean; compared: CodexRecordedRelease; drift: string }> {
  const release = codexReleaseOf(version);
  const recorded = codexReleaseRecorded(release);
  const compared = recorded ? release : CODEX_NEWEST_RECORDED_RELEASE;
  return {
    release, recorded, compared,
    drift: recorded ? '' : `Codex ${release} has no record: give each change from ${compared} a disposition and record it in tests/support/releases/${release}/.`,
  };
}
