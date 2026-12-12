// ------------------------------------------------------------------------------------------------
//                ambientGoogleFields.test.ts - An external account's JSON sources, learned by the field the library reads (checklist 6)
// ------------------------------------------------------------------------------------------------
// google-auth-library reads one field of a `json` subject token file and of an executable's cached
// response; the rest of either document is no credential. A turn that prints such a file (through the
// public driver, tests/support/ambientTurns.ts) has the token replaced and the document's other fields
// left as they are; only a document that does not parse, which the library may quote whole, is learned
// whole. Fake values only.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { temporaryDirectory } from './support/harness.js';
import { ambientTurn, PLACEHOLDER, VERTEX, writeFiles } from './support/ambientTurns.js';

const WELL_KNOWN = '.config/gcloud/application_default_credentials.json';
const ACCOUNT = { type: 'external_account', audience: '//iam.googleapis.com/locations/global/workforcePools/fake/providers/fake',
  subject_token_type: 'urn:ietf:params:oauth:token-type:id_token', token_url: 'https://sts.googleapis.com/v1/token' };
const TOKEN = 'eyJFAKEsubjectFieldToken.000000000000000001.sig';

/** The turn's text for `printed`, as published: JSON-escaped inside the outputs, with `token` replaced. */
const published = (printed: string, token: string) => JSON.stringify(printed.replace(token, PLACEHOLDER)).slice(1, -1);

test('a json subject token file and a cached executable response have their token replaced; the rest of each document stays', { timeout: 60_000 }, async (t) => {
  const subject = JSON.stringify({ id_token: TOKEN, expires_in: 3600, token_type: 'urn:ietf:params:oauth:token-type:id_token' });
  const cache = JSON.stringify({ version: 1, success: true, token_type: 'urn:ietf:params:oauth:token-type:id_token', id_token: TOKEN, expiration_time: 4102444800 });
  const sources: Record<string, (home: string) => Readonly<{ source: unknown; file: string; text: string }>> = {
    subject: (home) => ({ source: { file: join(home, 'subject.json'), format: { type: 'json', subject_token_field_name: 'id_token' } }, file: 'subject.json', text: subject }),
    cache: (home) => ({ source: { executable: { command: '/usr/bin/false --fake', output_file: join(home, 'cache.json') } }, file: 'cache.json', text: cache }),
  };
  for (const [name, arrange] of Object.entries(sources)) {
    const home = await temporaryDirectory(t);
    const { source, file, text } = arrange(home);
    await writeFiles(home, { [WELL_KNOWN]: { ...ACCOUNT, credential_source: source }, [file]: text });
    const printed = `cat ${file}: ${text} (end)`;
    if (name === 'cache') {
      const disabled = await ambientTurn(t, printed, home, VERTEX);
      assert.ok(disabled.text.includes(JSON.stringify(printed)), 'an executable without opt-in does not consume its cached token');
    }
    const run = await ambientTurn(t, printed, home, { ...VERTEX, GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' });
    assert.ok(run.text.includes(published(`cat ${file}: ${text} (end)`, TOKEN)), `${name}: ${run.text.slice(run.text.indexOf('cat '), run.text.indexOf('cat ') + 260)}`);
  }
});

test('Google consumes a text subject token whole and discards an invalid JSON subject token', { timeout: 60_000 }, async (t) => {
  const cases = { text: { format: { type: 'text' }, body: TOKEN }, 'text, a field named': { format: { type: 'text', subject_token_field_name: 'id_token' }, body: `{"id_token":"${TOKEN}"}` },
    unparsable: { format: { type: 'json', subject_token_field_name: 'id_token' }, body: `{"id_token":"${TOKEN}"` } };
  for (const [name, { format, body }] of Object.entries(cases)) {
    const home = await temporaryDirectory(t);
    await writeFiles(home, { [WELL_KNOWN]: { ...ACCOUNT, credential_source: { file: join(home, 'subject'), format } }, subject: body });
    const run = await ambientTurn(t, `whole ${body.trim()} (end)`, home, VERTEX);
    const expected = `whole ${format.type === 'text' ? PLACEHOLDER : body} (end)`;
    assert.ok(run.text.includes(JSON.stringify(expected)), `${name}: ${run.text}`);
  }
});

test('a bare Authorization scheme in a Google credential source leaves ordinary text unchanged', async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { [WELL_KNOWN]: { ...ACCOUNT, credential_source: {
    url: 'http://127.0.0.1:9', headers: { Authorization: 'Negotiate' },
  } } });
  const run = await ambientTurn(t, 'Use Negotiate here', home, VERTEX);
  assert.ok(run.text.includes('Use Negotiate here'));
});

test('a Google Authorization header keeps its genuine scheme-name tail visible in ordinary prose', async (t) => {
  const home = await temporaryDirectory(t);
  const first = 'test-value-0000-first';
  await writeFiles(home, { [WELL_KNOWN]: { ...ACCOUNT, credential_source: {
    url: 'http://127.0.0.1:9', headers: { Authorization: first + ' Negotiate' },
  } } });
  const run = await ambientTurn(t, `Please use Negotiate here. The raw word is ${first}.`, home, VERTEX);
  assert.ok(run.text.includes(JSON.stringify('Please use Negotiate here. The raw word is [REDACTED].')), run.text);
});
