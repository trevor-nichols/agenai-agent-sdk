import assert from 'node:assert/strict';
import test from 'node:test';

import {
  expectedWholeTurnCaseKeys, plantedWholeTurnDifferences, type CompletedWholeTurnCase,
  type TurnDifference, type WholeTurnPart, WHOLE_TURN_PARTS,
} from './credentialDifferentialTurns.js';

const ordinarySweepName = 'every recorded field preserves ordinary text and Codex replies without a display policy';
const chunkSweepName = "a credential split across two stdout chunks and two stderr chunks, in Codex's recorded turns, gives the application exactly what an ordinary value cut alike gives, with the placeholder for it, and Codex the same writes";
export const deltaSweepName = "a credential split across two deltas of its stream, with a display policy, in Codex's recorded turns, gives the application exactly what an ordinary value cut alike gives, with the placeholder for it, and Codex the same writes";

export function assertTurnSweep(found: readonly TurnDifference[]) {
  const problems = found.flatMap(({ name, problems }) => problems.map((problem) => `${name}: ${problem}`));
  assert.equal(problems.length, 0, problems.slice(0, 20).join('\n'));
  assert.deepEqual(found.filter(({ refused }) => refused.length > 0).map(({ name }) => name), []);
  assert.deepEqual([...new Set(found.filter(({ completed }) => !completed).map(({ name }) => name))], []);
}

function assertWholeTurnSweep(part: WholeTurnPart, completed: readonly CompletedWholeTurnCase[]) {
  const expected = expectedWholeTurnCaseKeys(part);
  assert.equal(completed.length, expected.length, `whole-turn part ${part} completed the wrong number of cases`);
  const mismatch = expected.findIndex((key, index) => key !== completed[index]?.key);
  assert.equal(mismatch, -1, `whole-turn part ${part} completed a different case at index ${mismatch}`);
  assertTurnSweep(completed.map(({ difference }) => difference));
}

type WholeTurnSweepKind = 'plain' | 'chunks';

export function wholeTurnSweep(
  kind: WholeTurnSweepKind,
  part: WholeTurnPart,
  execute: typeof plantedWholeTurnDifferences = plantedWholeTurnDifferences,
) {
  const name = kind === 'plain' ? ordinarySweepName : chunkSweepName;
  const input = kind === 'plain' ? { policy: false } : { policy: true, split: true };
  return {
    name: `${name} (part ${part} of ${WHOLE_TURN_PARTS.length})`,
    async run() {
      assertWholeTurnSweep(part, await execute(input, part));
    },
  };
}

export function testWholeTurnSweep(kind: WholeTurnSweepKind, part: WholeTurnPart) {
  const sweep = wholeTurnSweep(kind, part);
  test(sweep.name, sweep.run);
}
