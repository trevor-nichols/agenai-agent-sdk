// ------------------------------------------------------------------------------------------------
//                ambientSweep.test.ts - Every variable and path the Codex binary holds, classified, and each credential protected - Dependencies: ambientSweepRules, credentials, substitutionCensus
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createCodexCredentialSet } from '../src/node/credentials.js';
import { classifyCodexSourceNames, classifyCodexSweep, DELEGATED, expandCodexSweep, groupCodexSweep, type SweepEntry, type SweepGroup } from './support/ambientSweepRules.js';
import { installedCodexBinary, sweepRecordFile, SWEEP_CLASSES, type SweepSources } from './support/ambientSweepGenerate.js';
import { CODEX_RECORDED_RELEASES, codexInstalledRecord, readCodexRelease } from './support/codexReleases.js';
import { installedCodexVersion } from './support/installedCodex.js';
import { installedGitOrigin } from './support/installedGitOrigin.js';
import { CENSUS } from './support/substitutionCensus.js';

type TargetSweep = Readonly<{ target: string; variables: readonly SweepGroup[]; paths: readonly SweepGroup[]; sourceVariables: readonly SweepGroup[] }>;
type MainSweep = TargetSweep & Readonly<{ classes: Readonly<Record<string, string>>; delegated: Readonly<Record<string, SweepEntry>>; sources: SweepSources }>;
/**
 * Each recorded release's sweep, one record per build: the x86-64 compiler keeps some names only in pieces, so its
 * binary holds other strings. The darwin-arm64 record also holds the release's source scan.
 */
const SWEEPS = new Map(CODEX_RECORDED_RELEASES.map((release) => {
  const main = readCodexRelease<MainSweep>(release, sweepRecordFile('darwin-arm64'));
  const targets: Readonly<Record<string, TargetSweep>> = { 'darwin-arm64': main, 'linux-x64': readCodexRelease<TargetSweep>(release, sweepRecordFile('linux-x64')) };
  return [release, { main, targets }] as const;
}));
const ENTRIES: readonly (readonly [string, SweepEntry])[] = [...SWEEPS.values()].flatMap(({ main, targets }) => [
  ...Object.values(targets).flatMap((sweep) => [sweep.variables, sweep.paths, sweep.sourceVariables].flatMap((groups) => Object.entries(expandCodexSweep(groups)))),
  ...Object.entries(main.delegated),
]);
const CREDENTIAL = new Set(['credential store', 'credential variable']);
const PROTECTIONS = new Set(['codex variable', 'library variable', 'proxy userinfo', 'otlp headers', 'config/read', 'plugin reader']);
const named = (protection: string) => ENTRIES.filter(([, entry]) => entry.learnedBy === protection).map(([name]) => name);
const exposed = (env: Readonly<Record<string, string>>, value: string) => createCodexCredentialSet({ env }).exposes(`before ${value} after`);

// ------------------------------------------------------------------------------------------------
//                The Record
// ------------------------------------------------------------------------------------------------

test('every recorded name and path has one of the four classes and its evidence, and each credential says what protects it', () => {
  for (const { main } of SWEEPS.values()) assert.deepEqual(main.classes, SWEEP_CLASSES);
  for (const [name, entry] of ENTRIES) {
    assert.ok(Object.hasOwn(SWEEP_CLASSES, entry.class), name);
    assert.ok(entry.evidence.trim().length > 0, name);
    if (CREDENTIAL.has(entry.class)) assert.ok(entry.learnedBy && (PROTECTIONS.has(entry.learnedBy) || entry.learnedBy.startsWith('site:')), name);
  }
});

test('every name the sources read has its source line and a class, and every computed read in the workspace says where its names come from', () => {
  for (const [release, { main, targets }] of SWEEPS) {
    assert.equal(main.sources.tag, `rust-v${release}`);
    for (const [target, sweep] of Object.entries(targets)) {
      assert.equal(sweep.target, target);
      assert.deepEqual(Object.keys(expandCodexSweep(sweep.sourceVariables)).sort(), Object.keys(main.sources.names).sort(), `${release} ${target}`);
    }
    for (const [name, at] of Object.entries(main.sources.names)) assert.match(at, /^(?:listed )?[\w.+-]+\/\S+\.rs:\d+/u, `${release} ${name}`);
    for (const [site, from] of Object.entries(main.sources.computed)) assert.ok(site.startsWith('codex/') && from.length > 0, `${release} ${site}`);
  }
});

test('every census site a credential names exists, and the provider learns it or reports it untraced', () => {
  for (const [name, { learnedBy }] of ENTRIES) {
    if (!learnedBy?.startsWith('site:')) continue;
    const site = CENSUS.sites.find(({ id }) => id === learnedBy.slice('site:'.length));
    assert.ok(site && ['learned', 'untraced'].includes(site.handling), `${name}: ${learnedBy}`);
  }
});

// ------------------------------------------------------------------------------------------------
//                Variables
// ------------------------------------------------------------------------------------------------

test("each of Codex's own credential variables is learned at any length, and a library's from D59's floor", () => {
  for (const name of named('codex variable')) assert.equal(exposed({ [name]: 'q7Zp' }, 'q7Zp'), true, name);
  for (const name of named('library variable')) {
    assert.deepEqual([exposed({ [name]: 'test-value-0000-library' }, 'test-value-0000-library'), exposed({ [name]: 'q7Zp9x' }, 'q7Zp9x')], [true, false], name);
  }
});

test('each proxy variable teaches its userinfo password and not its user, and each OTLP header list every value but under a category name', () => {
  for (const name of named('proxy userinfo')) {
    const env = { [name]: 'http://test-value-0000-proxy-user:test-value-0000-proxy%2Dpass@127.0.0.1:9' };
    assert.deepEqual(['test-value-0000-proxy-pass', 'test-value-0000-proxy%2Dpass', 'test-value-0000-proxy-user'].map((value) => exposed(env, value)), [true, true, false], name);
  }
  for (const name of named('otlp headers')) {
    const env = { [name]: 'authorization=Bearer%20test-value-0000-otlp-token,x-api-key=test-value-0000-otlp-key,x-team=test-value-0000-otlp-team,x-region=test-value-0000-otlp-region' };
    assert.deepEqual(['test-value-0000-otlp-token', 'test-value-0000-otlp-key', 'test-value-0000-otlp-team', 'test-value-0000-otlp-region'].map((value) => exposed(env, value)),
      [true, true, true, false], name);
  }
});

// ------------------------------------------------------------------------------------------------
//                Drift
// ------------------------------------------------------------------------------------------------

test('a new name that extends a recorded one, or a new file named for a credential, is unclassified until a rule covers it', () => {
  const binary = ['AWS_SECRET_ACCESS_KEY', 'AWS_SECRET_ACCESS_KEY_FILE', '~/.config/newtool/credentials.json', '~/.git-credentials', '/etc/newtool/api.token'].join('\0');
  const { unclassified } = classifyCodexSweep(`\0${binary}\0`, ['AWS_SECRET_ACCESS_KEY']);
  assert.deepEqual(unclassified.map((entry) => entry.split(' :: ')[0]).sort(),
    ['/etc/newtool/api.token', 'AWS_SECRET_ACCESS_KEY_FILE', '~/.config/newtool/credentials.json', '~/.git-credentials']);
});

test('the installed Codex binary holds exactly its own release\'s recorded names and paths, each classified as recorded (AGEN_AI_CODEX_SCHEMA=1)', async (t) => {
  if (process.env.AGEN_AI_CODEX_SCHEMA !== '1') return t.skip('Set AGEN_AI_CODEX_SCHEMA=1 to compare with the installed Codex.');
  const installed = codexInstalledRecord(await installedCodexVersion());
  assert.ok(installed.recorded, `${installed.drift} Scan the tag's sources and generate its sweep with tests/support/ambientSweepGenerate.ts.`);
  const { main, targets } = SWEEPS.get(installed.compared)!;
  const target = `${process.platform}-${process.arch}`;
  assert.ok(Object.hasOwn(targets, target), `No ${installed.release} sweep is recorded for ${target}: generate one with tests/support/ambientSweepGenerate.ts.`);
  const sweep = targets[target]!;
  const binary = installedCodexBinary();
  const { variables, paths, unclassified } = classifyCodexSweep(binary, Object.keys(main.sources.names));
  const fromSources = classifyCodexSourceNames(binary, main.sources.names);

  assert.deepEqual([...unclassified, ...fromSources.unclassified], [], 'A credential-shaped name or path matches no rule: classify it in ambientSweepRules.ts and regenerate.');
  assert.deepEqual(groupCodexSweep(variables), sweep.variables, 'The binary\'s variable names changed: regenerate with tests/support/ambientSweepGenerate.ts.');
  assert.deepEqual(groupCodexSweep(paths), sweep.paths, 'The binary\'s paths changed: regenerate with tests/support/ambientSweepGenerate.ts.');
  assert.deepEqual(groupCodexSweep(fromSources.variables), sweep.sourceVariables, 'A name the sources read is classified differently against this binary.');
  assert.deepEqual(main.delegated, DELEGATED);
});

test('the installed Codex reports a git origin without the password its remote URL carries (AGEN_AI_CODEX_SCHEMA=1)', async (t) => {
  if (process.env.AGEN_AI_CODEX_SCHEMA !== '1') return t.skip('Set AGEN_AI_CODEX_SCHEMA=1 to run the installed Codex.');
  assert.deepEqual(await installedGitOrigin('test-value-0000-git-remote-password'), { originUrl: 'https://example.invalid/repo.git', passwordSeen: false });
});
