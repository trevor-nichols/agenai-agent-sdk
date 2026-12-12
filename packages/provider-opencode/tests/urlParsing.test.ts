// ------------------------------------------------------------------------------------------------
//                urlParsing.test.ts - Latin-1 URLs in Google credential accounts and form answers
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { before } from 'node:test';

import { openCodeGoogleAccountRoute } from '../src/node/ambient/googleAccounts.js';
import { openCodeProviderText } from '../src/node/raw.js';
import { openCodeAnswerProblem } from '../src/node/requests/formAnswer.js';

const url = 'https://tëst.example.invalid/x';
const invalid = 'not a url';

before(() => {
  // Node 22 can reject a valid Latin-1 URL after optimizing URL.canParse.
  for (let round = 0; round < 200_000; round++) URL.canParse(round % 2 ? 'https://example.invalid/' : invalid);
});

test('a Google external account accepts a Latin-1 resource manager URL', () => {
  const account = {
    type: 'external_account',
    audience: 'fixture-audience',
    credential_source: { file: 'subject.txt' },
  };
  assert.deepEqual(openCodeGoogleAccountRoute({ ...account, cloud_resource_manager_url: url }), {
    universe: 'googleapis.com',
    route: {
      kind: 'external', subject: { kind: 'file', path: 'subject.txt', field: undefined },
      id: undefined, secret: undefined, urls: [undefined, undefined, url],
    },
  });
  assert.equal(openCodeGoogleAccountRoute({ ...account, cloud_resource_manager_url: invalid }), undefined);
});

test('a URI form field accepts a Latin-1 URL and refuses invalid input', () => {
  const fields = [{ key: openCodeProviderText('url'), type: openCodeProviderText('string'), format: openCodeProviderText('uri') }];
  assert.deepEqual([openCodeAnswerProblem(fields, { url }), openCodeAnswerProblem(fields, { url: invalid })],
    [undefined, 'field 1 expects a URI']);
});
