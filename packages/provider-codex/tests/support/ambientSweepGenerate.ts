// ------------------------------------------------------------------------------------------------
//                ambientSweepGenerate.ts - Writes a release's ambient sweep record from its Codex binary - Dependencies: ambientSweepRules, installedCodex
// ------------------------------------------------------------------------------------------------

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { classifyCodexSourceNames, classifyCodexSweep, DELEGATED, groupCodexSweep } from './ambientSweepRules.js';
import { codexReleaseFile, codexReleaseOf } from './codexReleases.js';
import { installedCodexVersion } from './installedCodex.js';

export const SWEEP_CLASSES = {
  'credential store': 'a file, directory or variable naming one that holds credentials Codex, a bundled library or the gcloud it runs reads',
  'credential variable': 'an environment variable whose value is a credential Codex, a bundled library or the gcloud it runs reads',
  ordinary: 'read, or possibly read, but holding no credential',
  'not applicable': 'not a variable or path Codex reads from the provider\'s environment: a fragment, a constant, or another program\'s',
} as const;

/** The installed `codex` binary's text. */
export function installedCodexBinary(): string {
  return readFileSync(realpathSync(execFileSync('which', ['codex'], { encoding: 'utf8' }).trim()), 'latin1');
}

/**
 * The environment names a release's sources read, as a source scan of its tagged archive and the crates its `Cargo.lock`
 * pins found them: the tag, the archive's digest and what the scan covered, then what it found.
 */
export interface SweepSources {
  readonly tag: string;
  readonly archiveSha256: string;
  readonly scope: string;
  /** Each name, with its first source line. */
  readonly names: Readonly<Record<string, string>>;
  /** Each read of a computed name in the Codex workspace, and where its names come from. */
  readonly computed: Readonly<Record<string, string>>;
  /** Each read of the whole environment in the Codex workspace. */
  readonly whole: readonly string[];
}

/** The name of a release's record for `target` in `releases/<release>/`: `darwin-arm64`'s is the main one, beside the sources. */
export const sweepRecordFile = (target: string) => target === 'darwin-arm64' ? 'ambientSweep.json' : `ambientSweep.${target}.json`;

/**
 * Usage: `node --import ./tests/support/homeGuard.mjs --import tsx tests/support/ambientSweepGenerate.ts [--sources scan.json]
 * [--binary path --version text --target platform-arch]`. Without `--binary` it reads the installed Codex; without a
 * scan the release's recorded sources stay. `--binary` reads a build for another target, which it never runs.
 */
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const flag = (name: string) => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? undefined : process.argv[at + 1]; };
  const path = flag('binary');
  const target = flag('target') ?? `${process.platform}-${process.arch}`;
  const version = path === undefined ? await installedCodexVersion() : flag('version');
  if (version === undefined) throw new Error('Name the version of the build --binary reads with --version.');
  const release = codexReleaseOf(version);
  const main = codexReleaseFile(release, sweepRecordFile('darwin-arm64'));
  const scan = flag('sources');
  const sources = scan !== undefined ? JSON.parse(readFileSync(scan, 'utf8')) as SweepSources
    : existsSync(main) ? (JSON.parse(readFileSync(main, 'utf8')) as { sources: SweepSources }).sources : undefined;
  if (!sources) throw new Error(`No recorded sources for ${release}: pass its source scan.`);
  const binary = path === undefined ? installedCodexBinary() : readFileSync(path, 'latin1');
  const { variables, paths, unclassified } = classifyCodexSweep(binary, Object.keys(sources.names));
  const fromSources = classifyCodexSourceNames(binary, sources.names);
  const missing = [...unclassified, ...fromSources.unclassified];
  if (missing.length > 0) throw new Error(`Credential-shaped names or paths no rule classifies:\n${missing.join('\n')}`);
  const source = `${version} (${target}): every environment variable name and file or directory path its binary holds (tests/support/binarySweep.ts), every name its ${sources.tag} sources read, classified by tests/support/ambientSweepRules.ts, and what the gcloud it runs reads`;
  const own = { source, target, variables: groupCodexSweep(variables), paths: groupCodexSweep(paths), sourceVariables: groupCodexSweep(fromSources.variables) };
  const record = target === 'darwin-arm64' ? { ...own, classes: SWEEP_CLASSES, delegated: DELEGATED, sources } : own;
  mkdirSync(new URL('.', main), { recursive: true });
  writeFileSync(codexReleaseFile(release, sweepRecordFile(target)), `${JSON.stringify(record, null, 1)}\n`);
  const count = (entries: Readonly<Record<string, { class: string }>>, kind: string) => Object.values(entries).filter((entry) => entry.class === kind).length;
  console.log(`${target}: variables ${Object.keys(variables).length} (stores ${count(variables, 'credential store')}, credentials ${count(variables, 'credential variable')}); paths ${Object.keys(paths).length} (stores ${count(paths, 'credential store')})`);
}
