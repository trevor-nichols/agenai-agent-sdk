// ------------------------------------------------------------------------------------------------
//                credentialSchemeRuns.test.ts - A run from inside a scheme value, against the D56 oracle (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { OPENCODE_CREDENTIAL_PLACEHOLDER as PLACEHOLDER } from '../src/node/credentialStream.js';
import { oracle } from './support/d56Oracle.js';
import { published } from './support/streamViews.js';

// Review 39 B: a scheme value's run counts only the token characters it covers toward half its token. Learned under
// `Authorization`, `Signature keyId=xx` has the scheme `Signature ` and the 8-character token `keyId=xx`.
test('a run from inside a scheme value counts only the token characters it covers: one inside the scheme word alone is ordinary text', () => {
  const key = 'Signature keyId=xx';
  const scheme = (value: string) => (value === key ? 'Signature '.length : 0);
  for (const chunking of ['whole', 'characters'] as const) {
    // All four letters from `Signature`, none from the token: ordinary text, cut there or followed by other text.
    for (const text of ['gnat landed.', 'gnat']) {
      assert.equal(published([key], [text], chunking, '', scheme), text, `${chunking} ${text}`);
      assert.equal(oracle([text], [key], '', scheme), text, text);
    }
    // `ture keyI` covers 4 of the token's 8 characters, half of it: replaced, whatever follows.
    for (const [text, shown] of [['ture keyI landed.', `${PLACEHOLDER} landed.`], ['ture keyI', PLACEHOLDER]] as const) {
      assert.equal(published([key], [text], chunking, '', scheme), shown, `${chunking} ${text}`);
      assert.equal(oracle([text], [key], '', scheme), shown, text);
    }
    // `ture key` covers 3: ordinary text.
    assert.equal(published([key], ['ture key landed.'], chunking, '', scheme), 'ture key landed.', chunking);
    assert.equal(oracle(['ture key landed.'], [key], '', scheme), 'ture key landed.');
  }
});
