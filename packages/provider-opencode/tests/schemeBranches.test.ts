// ------------------------------------------------------------------------------------------------
//                schemeBranches.test.ts - The literal header rule's three scheme branches, beside the whole value (item 6, Cursor's reviews 34 and 35)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeCredentialClaims, openCodeHeaderEntry, openCodeSchemeToken } from '../src/node/credentialNames.js';

test('each branch of the scheme rule: Authorization\'s token after any first word, a credential-named header\'s any genuine scheme, elsewhere a distinct one as registered', () => {
  const learned = ([name, value]: readonly string[]) =>
    openCodeCredentialClaims(value!, 8, false, openCodeHeaderEntry(name!), value!).map((found) => found.value);
  // A credential-named header (Authorization included) keeps its whole value beside the token; under Authorization a first
  // word at the floor or longer, no scheme there, is learned alone too (review 33 B).
  assert.deepEqual([['Authorization', 'Bot tv0000abcd'], ['proxy-authorization', 'GenieKey tv0000abcd'], ['Authorization', 'Basic dXNlcjpwYXNz'],
    ['X-Api-Key-Auth', 'digest tv0000abcd'], ['X-Upstream', 'ApiKey test-value-0000-abcdefghij'], ['X-Upstream', 'Api-Key test-value-0000-abcdefghij']].map(learned),
  [['tv0000abcd', 'Bot tv0000abcd'], ['tv0000abcd', 'GenieKey tv0000abcd', 'GenieKey'], ['dXNlcjpwYXNz', 'Basic dXNlcjpwYXNz'], ['tv0000abcd', 'digest tv0000abcd'],
    ['test-value-0000-abcdefghij'], ['test-value-0000-abcdefghij']]);
  assert.deepEqual([['X-Title', 'Bot tv0000abcd-0123456789'], ['X-Title', 'Digest summarizer-for-release-notes'], ['X-Title', 'Negotiate test-value-0000-abcdefghij'],
    ['X-Title', 'bearer test-value-0000-abcdefghij'], ['X-Title', 'Bearer short']].map(learned), [[], [], [], [], []]);
  const token = (value: string) => openCodeSchemeToken('X-Title', value)?.value ?? null;
  assert.deepEqual(['Token budget', 'Codex Assistant-0000-abcdefghij', 'Bearer two tokens-0000-abcdefghij'].map(token), [null, null, null]);
});
