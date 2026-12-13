import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { layers } from './support/redactedLayerReplay.js';

const sample = 'test-value-0000-label';
const message = 'Memo=' + sample + '.';
const replacement = 'Memo=[REDACTED].';
const env = (home: string) => ({ HOME: home, CODEX_HOME: join(home, '.codex') });

for (const installed of [false, true]) {
  test(`gcloud ${installed ? 'installation properties' : 'named configuration'} / section names follow Python dot semantics`, async (t) => {
    for (const separator of ['\u2028', '\u2029', '\u0085', '']) {
      const file = '[proxy]\n[foo' + separator + 'bar]\npassword=' + sample + '\n';
      const home = await layers(t, installed ? { 'fixture-sdk/properties': file, 'fixture-sdk/bin/gcloud': '' }
        : { '.config/gcloud/configurations/config_default': file });
      const effectiveEnv = installed ? { ...env(home), PATH: join(home, 'fixture-sdk/bin') } : env(home);
      assert.deepEqual(await publishedMessageBatch({ model_provider: 'gcp' }, effectiveEnv, [message]), [message], JSON.stringify(separator));
    }
  });
}

for (const name of ['subject', ' ', '']) {
  test('Google selects the configured JSON member ' + JSON.stringify(name), async (t) => {
    const home = await layers(t, { 'subject.json': JSON.stringify({ [name]: sample, fallback: 'test-value-0001-ordinary' }) });
    const path = join(home, 'account.json');
    await writeFile(path, JSON.stringify({
      type: 'external_account', audience: 'fixture', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      token_url: 'http://127.0.0.1:9/token', credential_source: {
        file: join(home, 'subject.json'), format: { type: 'json', subject_token_field_name: name },
      },
    }));
    const ordinary = 'Memo=test-value-0001-ordinary.';
    assert.deepEqual(await publishedMessageBatch({}, { ...env(home), GOOGLE_APPLICATION_CREDENTIALS: path }, [message, ordinary]),
      [replacement, ordinary]);
  });
}

for (const slash of ['', '\\']) {
  test('TOML multiline literal preserves its authored CRLF form ' + JSON.stringify(slash), async (t) => {
    const raw = sample + slash + 'n\r\nmore';
    const decoded = raw.replace('\r\n', '\n');
    const home = await layers(t, { '.codex/environments.toml':
      "[[environments]]\nid='fixture'\nurl='wss://127.0.0.1:9'\nauth_bearer_token='''" + raw + "'''\n" });
    assert.deepEqual(await publishedMessageBatch({}, env(home), ['Memo=' + raw + '.', 'Memo=' + decoded + '.']), [replacement, replacement]);
  });
}
