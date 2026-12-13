// ------------------------------------------------------------------------------------------------
//                ambientTrace.test.ts - Every file the installed Codex touches at run time is one the census records - Dependencies: ambientTraceRules, installedCodexTrace
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import { expandCodexSweep, type SweepGroup } from './support/ambientSweepRules.js';
import { tracedScenarios, TRACE_RECORD_FILE } from './support/ambientTraceGenerate.js';
import { classifyCodexTracePaths } from './support/ambientTraceRules.js';
import { CODEX_RECORDED_RELEASES, codexInstalledRecord, readCodexRelease } from './support/codexReleases.js';
import { installedCodexVersion } from './support/installedCodex.js';
import { installedWorkspacePlugin } from './support/installedWorkspacePlugin.js';
import { CENSUS } from './support/substitutionCensus.js';
import { REFUSED_CONNECTS } from './support/traceConnects.js';

/** Each recorded release's own trace: what that release touches and starts. */
const TRACES = new Map(CODEX_RECORDED_RELEASES.map((release) => {
  const trace = readCodexRelease<Readonly<{ source: string; files: readonly SweepGroup[]; programs: readonly SweepGroup[] }>>(release, TRACE_RECORD_FILE);
  return [release, { files: expandCodexSweep(trace.files), programs: expandCodexSweep(trace.programs) }] as const;
}));
const schema = process.env.AGEN_AI_CODEX_SCHEMA === '1';
const strace = (() => {
  try {
    execFileSync('strace', ['-V'], { stdio: 'ignore' });
    return process.platform === 'linux';
  } catch {
    return false;
  }
})();

test('every traced file and program has a class and evidence, and each credential store a census site or config/read', () => {
  for (const [release, { files, programs }] of TRACES) {
    for (const [path, entry] of Object.entries({ ...files, ...programs })) {
      assert.ok(entry.evidence.trim().length > 0, `${release} ${path}`);
      if (!entry.class.startsWith('credential')) continue;
      const site = entry.learnedBy?.startsWith('site:') ? CENSUS.sites.find(({ id }) => id === entry.learnedBy!.slice('site:'.length)) : undefined;
      assert.ok(entry.learnedBy === 'config/read' || (site && ['learned', 'untraced'].includes(site.handling)), `${release} ${path}: ${entry.learnedBy}`);
    }
  }
});

test('every recorded file and program is classified as the rules classify it now', () => {
  for (const [release, { files, programs }] of TRACES) {
    const now = classifyCodexTracePaths(Object.keys(files), Object.keys(programs));
    assert.deepEqual(now, { files, programs, unclassified: [] }, `A trace rule changed: regenerate ${release}'s record with tests/support/ambientTraceGenerate.ts.`);
  }
});

test('a CA trust store is a system certificate location, not a private key there nor a path that only holds ssl or certs', () => {
  const keys = ['/etc/ssl/private/server.key', '/etc/pki/tls/private/client.pem', '/etc/ssl/certs/client.key', '$HOME/.ssl/client.key', '$WORK/certs/service-key.pem'];
  const { files, unclassified } = classifyCodexTracePaths(['/etc/ssl/certs/OISTE_WISeKey_Global_Root_GB_CA.pem', ...keys], []);

  assert.equal(files['/etc/ssl/certs/OISTE_WISeKey_Global_Root_GB_CA.pem']!.class, 'ordinary');
  assert.deepEqual(unclassified, keys);
});

test('the installed Codex under strace touches no file, starts no program the census lacks and connects only where a rule allows (AGEN_AI_CODEX_SCHEMA=1, Linux with strace)', async (t) => {
  if (!schema || !strace) return t.skip('Set AGEN_AI_CODEX_SCHEMA=1 on Linux with strace to trace the installed Codex.');
  const installed = codexInstalledRecord(await installedCodexVersion());
  const record = TRACES.get(installed.compared)!;
  const { files, programs, unclassified, connects } = await tracedScenarios(1);

  assert.deepEqual(unclassified, [], 'A traced path or program matches no rule: classify it in ambientTraceRules.ts and regenerate.');
  assert.deepEqual(Object.keys(files).filter((path) => !Object.hasOwn(record.files, path)), [],
    `Codex touches a file ${installed.compared}'s census lacks: classify it and regenerate. ${installed.drift}`.trim());
  assert.deepEqual(Object.keys(programs).filter((path) => !Object.hasOwn(record.programs, path)), [],
    `Codex starts a program ${installed.compared}'s census lacks. ${installed.drift}`.trim());
  assert.deepEqual(connects.filter((entry) => REFUSED_CONNECTS.has(entry.class)).map((entry) => `${entry.call} ${entry.target}: ${entry.class}`), [],
    'A traced launch connected or sent to a target no rule allows.');
  // Codex reaches its closed model port in the turn's scenario: no connect read means the parse read nothing.
  assert.ok(connects.length > 0, 'The traces parsed no connect at all.');
});

test('the installed Codex starts no MCP server of a plugin package it works in or under (AGEN_AI_CODEX_SCHEMA=1)', async (t) => {
  if (!schema) return t.skip('Set AGEN_AI_CODEX_SCHEMA=1 to run the installed Codex.');
  assert.deepEqual([await installedWorkspacePlugin('root'), await installedWorkspacePlugin('nested')], [false, false]);
});
