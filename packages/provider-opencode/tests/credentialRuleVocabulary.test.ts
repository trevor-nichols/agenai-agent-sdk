import assert from 'node:assert/strict';

import { openCodeCredentialClaims, openCodeHeaderEntry, openCodeNameClass, openCodeTrimCredential } from '../src/node/credentialNames.js';
import { credentialCaseTest } from './support/credentialCaseLog.js';
import { verify } from './support/credentialRulePublication.js';
import { lengths, registerAuthorizationVocabulary, registerPublicVocabulary, schemeFixture, spaces } from './support/credentialRuleVocabulary.js';
import { representativeVocabulary } from './support/credentialRuleRepresentatives.js';
import { claimOracle, type D56Claim } from './support/d56Oracle.js';

const test = credentialCaseTest('G-O1');

registerPublicVocabulary(representativeVocabulary);

test('every whitespace, length and lookalike uses the credential classifiers and preserves ordinary text', () => {
  for (const code of spaces) {
    const space = String.fromCodePoint(code);
    for (const length of lengths) {
      for (const [padding, separator] of [[space, ' '], ['', space]] as const) {
        const { effective, probes, claims } = schemeFixture(padding, separator, length);
        const actual = Object.values(effective.mcp.servers).flatMap(({ headers }) =>
          Object.entries(headers).flatMap(([name, value]) => {
            const named = name !== 'X-Example' && /^[\x00-\x7f]+$/u.test(name);
            assert.equal(openCodeNameClass(name), named ? 'credential' : 'unclassified', name);
            return openCodeCredentialClaims(value, 8, false, openCodeHeaderEntry(name), value).flatMap((claim): D56Claim[] => {
              const trimmed = openCodeTrimCredential(claim.value);
              return [{ text: claim.value, token: claim.tokenRange },
                ...trimmed === claim.value ? [] : [{ text: trimmed, wholeOnly: true as const }]];
            });
          }));
        assert.deepEqual(probes.map((probe) => claimOracle([probe], actual)), probes.map((probe) => claimOracle([probe], claims)),
          `U+${code.toString(16)} / ${padding ? 'padding' : 'separator'} / ${length}`);
      }
    }
  }
});

test('a fresh part beginning inside a protected key masks the run and keeps ordinary trailing text', async () => {
  const secret = 'test-value-0000-scheme-start-cut';
  await verify({ effective: {}, declared: [secret] }, [secret.slice(4) + ' next line', 'ordinary next line'], [{ text: secret }]);
});

registerAuthorizationVocabulary();
