// ------------------------------------------------------------------------------------------------
//                credentialSourceMatrix.test.ts - The credential source table, and its matrix over the variables (checklist 6)
// ------------------------------------------------------------------------------------------------
// The default lane of the credential source matrix (tests/support/credentialMatrix.ts), in three files by where a source's
// value comes from: this one's variables, credentialSourceMatrixConfiguration's options and configuration, and
// credentialSourceMatrixStores' stores. Every shape on every source runs in tests/exhaustive/credentialSourceMatrix.test.ts.

import assert from 'node:assert/strict';
import test from 'node:test';

import { CLAUDE_CODE_CREDENTIAL_SOURCES } from '../src/node/credentialSources.js';
import { familyOf, matrixPlans, matrixSources, registerMatrix, ruleRepresentatives } from './support/credentialMatrix.js';
import { matrixRule, shapes } from './support/credentialMatrixOracle.js';
import { expectedCredentialSources } from './support/credentialSourceContract.js';
import { credentialSourceEvidence } from './support/credentialSourceEvidence.js';

const sources = Object.keys(expectedCredentialSources);

test('the credential source table matches the independent native input contract', () => {
  assert.deepEqual(Object.keys(CLAUDE_CODE_CREDENTIAL_SOURCES).sort(), [...sources].sort());
  assert.deepEqual(CLAUDE_CODE_CREDENTIAL_SOURCES, expectedCredentialSources);
  assert.deepEqual(Object.keys(credentialSourceEvidence).sort(), [...sources].sort());
});

test('the default lane runs every shape on one source of each rule, and the spelling-bearing shapes on every source, in one file each', () => {
  const plans = matrixPlans('default');
  const shown = (source: string) => new Set(plans.filter((plan) => plan.source === source).map((plan) => plan.shape.name));
  for (const source of ruleRepresentatives.values()) assert.equal(shown(source).size, shapes.length, source);
  for (const source of matrixSources) {
    assert.ok(shown(source).has('padded') && shown(source).has('escaped token'), source);
    assert.ok([...shown(source)].every((shape) => matrixPlans('exhaustive').some((plan) => plan.source === source && plan.shape.name === shape)));
    assert.equal(ruleRepresentatives.get(matrixRule(source)) !== undefined, true, source);
  }
  assert.equal(familyOf('S3_SECRET_ACCESS_KEY'), 'environment');
  assert.equal(new Set(matrixSources.map(familyOf)).size, 3);
  assert.equal((['environment', 'configuration', 'stores'] as const).reduce((count, family) => count + matrixPlans('default', family).length, 0), plans.length);
});

registerMatrix('default', 'environment');
