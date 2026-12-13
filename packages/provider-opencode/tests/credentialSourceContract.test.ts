import assert from 'node:assert/strict';

import { OPENCODE_CREDENTIAL_SOURCES } from '../src/node/credentialSources.js';
import { credentialCaseTest, logCredentialComparisons } from './support/credentialCaseLog.js';
import { cases, sourceKeys } from './support/credentialSourceCases.js';
import { credentialSourceFixtures, requiredCredentialNames, requiredCredentialShapes, sourceContract } from './support/credentialSourceFixtures.js';

const test = credentialCaseTest('G-O2');

test('each source matches the independent admission and spelling contract and has a public fixture', (context) => {
  assert.deepEqual(Object.keys(OPENCODE_CREDENTIAL_SOURCES).sort(), [...sourceKeys].sort());
  assert.deepEqual(Object.keys(credentialSourceFixtures).sort(), [...sourceKeys].sort());
  for (const source of sourceKeys) {
    const { origin, minimum, grammar, written } = OPENCODE_CREDENTIAL_SOURCES[source];
    const actual = OPENCODE_CREDENTIAL_SOURCES[source];
    const expected = sourceContract(source);
    const references = 'references' in actual ? actual.references : undefined;
    assert.deepEqual({ origin, minimum, grammar, written: [...written].sort(), references }, expected, source);
  }
  const names = cases.map(({ source, shape, header, spelling }) => [source, shape, header, spelling].join(' / '));
  const required = sourceKeys.flatMap((source) => requiredCredentialShapes.flatMap((shape) =>
    requiredCredentialNames(source, shape).flatMap((name) => ['decoded', ...sourceContract(source).written]
      .map((spelling) => [source, shape, name, spelling].join(' / ')))));
  assert.deepEqual(names.sort(), required.sort(), 'every source must exercise its required shapes, name rules and encodings');
  const comparisons = cases.reduce((count, row) => count + row.texts.length, 0);
  context.diagnostic(`${sourceKeys.length} sources, ${cases.length} fixtures, ${comparisons} public content.delta comparisons`);
  logCredentialComparisons(names, required);
});
