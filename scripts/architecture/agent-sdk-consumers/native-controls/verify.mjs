// ------------------------------------------------------------------------------------------------
//                verify.mjs - Read a completed focused proof before importing any installed package
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { digest, drivers, inspectArchives, inspectInstall, physicalFile } from './integrity.mjs';

export const peers = {
  latest: { '@cursor/sdk': '1.7.0', '@anthropic-ai/claude-agent-sdk': '0.3.358' },
  floor: { '@cursor/sdk': '1.4.2', '@anthropic-ai/claude-agent-sdk': '0.3.328' },
};
const expectedCases = {
  latest: [
    'defaults', 'versions', 'v1', 'codex', 'cursor', 'claude-code', 'grok-build', 'examples',
    'direct-codex', 'direct-cursor', 'direct-claude-code', 'direct-grok-build',
  ],
  floor: ['floor-defaults'],
  replay: ['replay', 'forgery'],
};

export function checkCases(key, result) {
  const cases = expectedCases[key].map(name => 'native-controls-' + name);
  assert.deepEqual(result, { cases }, 'Missing or extra native-controls cases in ' + key);
  return cases;
}

async function exampleDigests(directory) {
  const files = {};
  async function visit(relative) {
    for (const entry of await readdir(join(directory, relative), { withFileTypes: true })) {
      if (!relative && entry.name === 'node_modules') continue;
      const file = join(relative, entry.name);
      if (entry.isDirectory()) await visit(file);
      else files[file] = digest(await physicalFile(join(directory, file)));
    }
  }
  await visit('');
  return files;
}

// A pre-launch refusal has no observed runtime. Only this Cursor case shares its
// discovery with the completed run. Keep the fixture scope distinct from observation.
export function scriptedScope(group, scenario) {
  const { provider, runtime, send } = group[scenario];
  if (runtime == null) {
    assert.equal(provider, 'cursor_sdk');
    assert.equal(scenario, 'refused');
    assert.equal(send, 'refused');
    assert.equal(group.completed.provider, provider);
    const { route, version } = group.completed.runtime;
    assert.equal(route, 'api_key');
    assert.equal(version, peers.latest['@cursor/sdk']);
    return { route: null, version: null, fixtureScope: { route, version } };
  }
  assert.ok(runtime.route && runtime.version);
  return { route: runtime.route, version: runtime.version };
}

export function checkGrokIdentityProof({ completed, assigned }) {
  assert.equal(completed.fields.find(row => row.field === 'reservationId')?.selected, completed.ids.sessionId);
  assert.ok(assigned, 'Missing provider-assigned Grok evidence');
  assert.equal(assigned.runtime.route, 'api-key');
  assert.equal(assigned.send, 'settled');
  assert.equal(assigned.terminal, 'completed');
  assert.equal(assigned.cleanup, 'confirmed');
  assert.ok(assigned.ids.sessionId && assigned.ids.sessionId !== completed.ids.sessionId);
  assert.ok(assigned.fields.some(row => row.field === 'sessionIdentity' && row.selected === 'provider-assigned'
    && row.required && row.outcome === 'matched'));
  assert.ok(!assigned.observations.some(row => row.kind === 'sent' && row.field === 'reservationId'));
  assert.ok(assigned.observations.some(row => row.kind === 'reported' && row.field === 'sessionIdentity'
    && row.timing === 'before_input' && row.source === '_x.ai/sessions/list' && row.value === 'provider-assigned'));
}

// Keep test IDs and terminal/cleanup distinctions in the report without copying prompts or native IDs.
async function scriptedOutcomes(directory) {
  const fixtures = JSON.parse(await physicalFile(join(directory, 'dist/receipts.json')));
  checkGrokIdentityProof(fixtures.grok);
  const outcomes = [];
  for (const [key, provider, test] of [
    ['codex', 'codex', 'codex'], ['cursor', 'cursor_sdk', 'cursor'],
    ['claude', 'claude_code', 'claude-code'], ['grok', 'grok_build', 'grok-build'],
  ]) {
    const group = fixtures[key];
    assert.equal(group.completed.terminal, 'completed');
    assert.equal(group.completed.cleanup, 'confirmed');
    assert.equal(group.refused.send, 'refused');
    for (const [scenario, receipt] of Object.entries(group)) {
      assert.equal(receipt.provider, provider);
      outcomes.push({
        testId: 'native-controls-' + test, scenario, provider, ...scriptedScope(group, scenario),
        send: receipt.send, terminal: receipt.terminal ?? null,
        cleanup: receipt.cleanup, reason: receipt.refusal?.code ?? receipt.invalidation?.code ?? null,
      });
    }
  }
  return outcomes;
}

function checkSource(source) {
  assert.match(source.revision, /^[a-f0-9]{40}$/u);
  assert.match(source.lockSha256, /^[a-f0-9]{64}$/u);
  if (source.kind === 'export') assert.match(source.manifestSha256, /^[a-f0-9]{64}$/u);
  else {
    assert.equal(source.kind, 'workspace');
    assert.equal(typeof source.dirty, 'boolean');
  }
}

export async function collectEvidence(root, { source, packages, node }) {
  checkSource(source);
  assert.match(node, /^v\d+\.\d+\.\d+$/u);
  assert.deepEqual(JSON.parse(await physicalFile(join(root, 'source.json'))), { source, node }, 'Source identity mismatch');
  const checksums = await inspectArchives(root, packages);
  assert.equal((await physicalFile(join(root, 'packages.sha256'))).toString(), checksums, 'Archive checksum list mismatch');
  const report = {
    proof: 'agent-sdk-native-controls-focused', version: 1, profile: 'native-controls', status: 'complete',
    scope: 'Scripted native controls and offline replay only. Excludes live qualification and full release evidence.',
    platform: process.platform, arch: process.arch, node, source, packages, drivers,
  };
  for (const [key, name] of [['latest', 'consumer'], ['floor', 'floor']]) {
    const directory = join(root, name);
    const install = await inspectInstall(root, directory, peers[key]);
    const files = await exampleDigests(directory);
    for (const file of ['proof.ts', 'dist/proof.js', 'dist/replay.js', 'replay.ts', 'package.json', 'pnpm-lock.yaml',
      ...['codex', 'cursor', 'claude-code', 'grok-build', 'host'].map(provider => 'examples/native-controls/' + provider + '.ts'),
      ...(key === 'latest' ? ['dist/receipts.json'] : [])]) {
      assert.ok(files[file], 'Missing packed example or replay file ' + file);
    }
    const cases = checkCases(key, JSON.parse(await physicalFile(join(directory, 'result.json'))));
    if (key === 'latest') cases.push(...checkCases('replay', JSON.parse(await physicalFile(join(directory, 'replay.json')))));
    report[key] = { ...install, files, cases };
    if (key === 'latest') report[key].scripted = await scriptedOutcomes(directory);
  }
  return report;
}

/** Verification reads only local bytes and resolution metadata. It never executes installed code. */
export async function verifyNativeControlsProof(tempRoot) {
  assert.ok(isAbsolute(tempRoot) && resolve(tempRoot) === tempRoot && await realpath(tempRoot) === tempRoot,
    'A physical absolute proof root is required');
  const file = join(tempRoot, 'native-controls.json');
  const report = JSON.parse(await physicalFile(file));
  assert.equal(report.status, 'complete');
  assert.equal(report.profile, 'native-controls');
  assert.deepEqual(report, await collectEvidence(tempRoot, report), 'Retained native-controls proof has changed');
  return report;
}
