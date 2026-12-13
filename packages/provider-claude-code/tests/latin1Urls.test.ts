// ------------------------------------------------------------------------------------------------
//                latin1Urls.test.ts - A URL with a Latin-1 host keeps each site's outcome once Node has optimized URL.canParse
// ------------------------------------------------------------------------------------------------
// Node 22's optimized URL.canParse rejects a flat one-byte string with a non-ASCII character, which the
// parser itself accepts. Each test warms it first, then asks the site about such a URL. Fake values only.

import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeCodeGoogleCredentials } from '../src/node/ambientGoogle.js';
import type { ClaudeCodeAmbientReader } from '../src/node/ambientReader.js';
import { claudeCodeProjectedUrl } from '../src/node/configurationReport.js';
import { claudeCodeLearnedText } from '../src/node/credentialVariables.js';

const LATIN1 = 'https://tëst.example.invalid/x';
const warm = () => { for (let round = 0; round < 200_000; round++) URL.canParse(round % 2 ? 'https://example.invalid/' : 'not a url'); };

test("a managed server's URL with a Latin-1 host is projected to its origin, as Claude reports it", () => {
  warm();
  assert.equal(claudeCodeProjectedUrl(LATIN1), 'https://xn--tst-jma.example.invalid/\u2026');
  assert.equal(claudeCodeProjectedUrl('not a url'), '(value set by your organization)');
});

const SECRET = 'test-value-0001-latin1-secret';
const SUBJECT = 'test-value-0002-latin1-subject';

/** What an external account's application default credentials file teaches with this `cloud_resource_manager_url`. */
async function learnedWith(managerUrl: string): Promise<readonly string[]> {
  const files = new Map([
    ['/fake/adc.json', JSON.stringify({ type: 'external_account', audience: '//iam.googleapis.com/test', client_id: 'test-client-0000',
      client_secret: SECRET, subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', cloud_resource_manager_url: managerUrl,
      credential_source: { file: '/fake/subject' } })],
    ['/fake/subject', SUBJECT],
  ]);
  const reader: ClaudeCodeAmbientReader = {
    env: { GOOGLE_APPLICATION_CREDENTIALS: '/fake/adc.json', HOME: '/fake/home' }, cwd: '/fake',
    read: async (path) => files.get(path), list: async () => [], onUntraced: () => undefined,
  };
  return (await claudeCodeGoogleCredentials(reader, false)).map(claudeCodeLearnedText);
}

test('an external account whose cloud_resource_manager_url has a Latin-1 host teaches its client secret and subject token', async () => {
  warm();
  const learned = await learnedWith(LATIN1);
  assert.ok(learned.includes(SECRET) && learned.includes(SUBJECT), JSON.stringify(learned));
  // The library refuses a URL its parser rejects before it sends either.
  assert.deepEqual(await learnedWith('not a url'), []);
});
