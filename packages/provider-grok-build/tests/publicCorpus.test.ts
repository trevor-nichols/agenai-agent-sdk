// ------------------------------------------------------------------------------------------------
//                publicCorpus.test.ts - Run both exhaustive Grok corpora without overlapping heaps
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { corpusFixtures, credentialReplayCases } from './support/nativeCorpus.js';
import { captures } from './support/parityAssertions.js';
import { policies } from './support/credentialAssertions.js';
import { recordedResponses } from './support/replayWire.js';

const run = promisify(execFile);
const worker = fileURLToPath(new URL('./support/credentialReplayWorker.ts', import.meta.url));
const CASES_PER_WORKER = 256;
for (const { file, fixture } of corpusFixtures().filter(({ fixture }) => fixture.turn || fixture.initialize
  || fixture.promptError || fixture.surface || fixture.fork || fixture.examples?.exactNativeOutput)) {
  test(`differential credential planting at every native string in ${file}`, { timeout: 1_200_000 }, async (t) => {
    // Bound each worker heap independently from the fixture size and the other two policies.
    const cases = credentialReplayCases(fixture).length;
    assert.ok(cases > 0);
    for (let start = 0; start < cases; start += CASES_PER_WORKER) {
      const end = Math.min(start + CASES_PER_WORKER, cases);
      const outputs = await Promise.all(policies.map((policy) => run(process.execPath,
        ['--import', 'tsx', worker, file, policy, 'all', String(start), String(end)],
        { timeout: 1_100_000, maxBuffer: 131_072 })));
      assert.ok(outputs.every(({ stdout }) => Number(stdout.trim()) === end - start));
    }
    t.diagnostic(`${cases} native string placements under ${policies.length} policies`);
  });
}

// This independent census catches a filter or worker that silently drops mutation paths.
const parityCounts: Readonly<Record<string, readonly [parity: number, unfamiliar: number]>> = {
  'account-quota/grok-build-legacy.json': [8, 0],
  'account-quota/grok-build.json': [10, 0],
  'v1.0.77/native-turn.json': [727, 167],
  'v1.0.77/plan-mode.json': [558, 152],
  'v1.0.77/shell-permission-and-question.json': [353, 89],
  'v1.0.77/subagent-permission.json': [639, 171],
  'v1.0.88/compact.json': [22, 9],
  'v1.0.88/initialize-and-session.json': [136, 0],
  'v1.0.89/credential-surface.json': [9, 0],
  'v1.0.89/prompt-rejection.json': [4, 0],
  'v1.0.89/session-fork.json': [11, 0],
};
assert.deepEqual(captures.map(({ file }) => file).sort(), Object.keys(parityCounts).sort());
const parityWorker = fileURLToPath(new URL('./support/publicParityWorker.ts', import.meta.url));
for (const { file, fixture } of captures) {
  test(`the public replay preserves data and exact answers across additive variants in ${file}`, { timeout: 1_200_000 }, async (t) => {
    const { stdout } = await run(process.execPath, ['--import', 'tsx', parityWorker, file],
      { timeout: 1_100_000, maxBuffer: 131_072 });
    const counts = /^(\d+) parity cases, (\d+) whole-message cases, 0 failures\n(\d+) response-envelope cases$/u.exec(stdout.trim());
    assert.ok(counts, 'Expected the completed per-recording census.');
    assert.deepEqual(counts.slice(1).map(Number), [...parityCounts[file]!, recordedResponses(fixture).length],
      `Incomplete parity census for ${file}`);
    t.diagnostic(stdout.trim());
  });
}
