import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type { CredentialCase as Cell } from './credentialCaseLog.js';
import { verifyReviewedDefault } from './credentialDefaultCoverage.js';

// The MS001 verdicts superseded by Rama's independent literal reading, with exact inputs and offsets.
const ramaPromotions = { records: 1_402, sha256: '00f6eb165ce20a698225e6dda493d649606905a3c24541623a2f1bf31777ee0a' };

function readCells(path: string): Cell[] {
  return readFileSync(path, 'utf8').trimEnd().split('\n').map((line): Cell => JSON.parse(line));
}

function counts(cells: readonly Cell[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const entry of cells) {
    const key = JSON.stringify(entry);
    result.set(key, (result.get(key) ?? 0) + 1);
  }
  return result;
}

function proveExhaustive(baseline: readonly Cell[], exhaustive: readonly Cell[]) {
  const ran = counts(exhaustive);
  const skipped = new Set(exhaustive.filter((cell) => cell[2] === 'skipped').map(([group, cell]) => JSON.stringify([group, cell])));
  const promoted: string[] = [];
  for (const [identity, number] of counts(baseline)) {
    if (ran.get(identity) === number) continue;
    const [group, cell, verdict, input] = JSON.parse(identity) as Cell;
    assert.ok((group === 'source' || cell[1] === 'percent') && verdict === 'visible' && !ran.has(identity), 'Unexpected baseline change: ' + identity);
    assert.equal(ran.get(JSON.stringify([group, cell, 'masked', input])), number, 'Missing replacement verdict: ' + identity);
    for (let occurrence = 0; occurrence < number; occurrence++) promoted.push(identity);
  }
  const sha256 = createHash('sha256').update(promoted.sort().join('\n')).digest('hex');
  assert.deepEqual({ records: promoted.length, sha256 }, ramaPromotions, 'Unexpected Rama verdict changes');
  for (const [group, cell, state] of baseline) {
    if (state === 'executed') assert.ok(!skipped.has(JSON.stringify([group, cell])), 'Executed cell moved to skipped');
  }
}

const [baselinePath, exhaustivePath, schemePath, sourcePath, selfCheck] = process.argv.slice(2);
assert.ok(baselinePath && exhaustivePath && schemePath && sourcePath,
  'Usage: node --import ./tests/support/homeGuard.mjs --import tsx tests/support/proveCredentialMatrixCoverage.ts BASELINE EXHAUSTIVE DEFAULT_SCHEME DEFAULT_SOURCE [--self-check]');
const baseline = readCells(baselinePath);
const exhaustive = readCells(exhaustivePath);
const defaults = [...readCells(schemePath).filter(([group]) => group === 'scheme'), ...readCells(sourcePath).filter(([group]) => group === 'source')];
proveExhaustive(baseline, exhaustive);
verifyReviewedDefault(defaults);
if (selfCheck === '--self-check') {
  const { checkDefaultProofRejectsOmissions } = await import('./credentialDefaultCoverageSelfChecks.js');
  checkDefaultProofRejectsOmissions(defaults);
  const restored = exhaustive.findIndex(([group, cell, state, input]) => group === 'source' && cell[1] === 'HTTP_PROXY'
    && cell[2] === 'scheme word' && state === 'masked' && input === 'Published: %53ignature.');
  assert.ok(restored >= 0, 'Expected the literal Rama verdict to damage');
  const [group, cell, , input] = exhaustive[restored]!;
  assert.throws(() => proveExhaustive(baseline, exhaustive.toSpliced(restored, 1, [group, cell, 'visible', input])), /Unexpected Rama verdict changes/u);
  console.log('Rejected a damaged default log, a selector-side omission, and a restored superseded exhaustive verdict.');
}
console.log(`Verified ${ramaPromotions.records} pinned Rama verdict changes. All other baseline verdicts match.`);
console.log(`Compared ${baseline.length} baseline, ${exhaustive.length} exhaustive and ${defaults.length} default case records.`);
