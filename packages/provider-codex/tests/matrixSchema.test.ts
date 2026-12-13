// ------------------------------------------------------------------------------------------------
//                matrixSchema.test.ts - The matrix's schema is generated from Codex's own, and every position it holds is found - Dependencies: matrixSchemaPrune, mapperMatrix
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { schemaPositions } from './support/mapperMatrix.js';
import { PRUNED_CODEX_SCHEMA, pruneCodexSchema, recordedMethods, serializedCodexSchema } from './support/matrixSchemaPrune.js';
import { PLANTING_TURNS } from './support/plantedTurns.js';

const prunedFile = () => readFileSync(new URL(`./support/${PRUNED_CODEX_SCHEMA}`, import.meta.url), 'utf8');

test('the pruned schema is exactly what the generator makes from the recorded Codex schema for the recorded methods', () => {
  assert.equal(prunedFile(), serializedCodexSchema(pruneCodexSchema()),
    'regenerate it with `node --import tsx tests/support/matrixSchemaPrune.ts`');
});

test('Codex\'s schema declares every method of the recorded traffic, so every recorded message is walked', () => {
  const pruned = JSON.parse(prunedFile()) as Record<'notifications' | 'requests', { oneOf: { properties: { method: { enum: string[] } } }[] }>;
  const methods = recordedMethods();
  for (const kind of ['notifications', 'requests'] as const) {
    assert.deepEqual(pruned[kind].oneOf.map((variant) => variant.properties.method.enum[0]).sort(), [...methods[kind]].sort());
  }
});

/** Counted when the walk resolved `$ref`, `oneOf`, `anyOf`, `allOf`, nullable wrappers and `const`; a walk that skips one finds fewer. */
const RECORDED_POSITIONS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  'native-subagent-turn': { envelope: 28, object: 67, enum: 35, discriminator: 16, tag: 3 },
  'file-change-turn': { envelope: 86, object: 119, enum: 12, discriminator: 19 },
  'runtime-events approval': { envelope: 22, object: 40, discriminator: 2, enum: 14, tag: 2 },
  'runtime-events question': { envelope: 3, object: 8, enum: 1 },
};

test('the walk finds each recorded message\'s envelope, enums, discriminators, externally tagged variants and objects', () => {
  const counts = Object.fromEntries(Object.entries(PLANTING_TURNS).map(([recording, turn]) => {
    const messages = [...turn.beforeApproval, ...turn.approval ? [turn.approval] : [], ...turn.afterApproval];
    const byKind: Record<string, number> = {};
    for (const position of messages.flatMap(schemaPositions)) {
      const kind = position.path.length === 0 ? 'envelope' : position.kind;
      byKind[kind] = (byKind[kind] ?? 0) + 1;
    }
    return [recording, byKind];
  }));
  assert.deepEqual(counts, RECORDED_POSITIONS);
});
