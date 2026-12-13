import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { layers } from './support/redactedLayerReplay.js';

const body = 'test-value-0000';
const candidate = body + '\ufffd';
const invalid = Buffer.concat([Buffer.from(body), Buffer.from([0xff])]);
const sources = ['Google text', 'Google JSON', 'AWS web identity', 'AWS profile config', 'AWS profile credentials'] as const;

for (const source of sources) for (const valid of [true, false]) {
  test(`${source} / ${valid ? 'encoded U+FFFD' : 'invalid UTF-8'}`, async (t) => {
    const home = await layers(t, { '.aws/config': '', '.aws/credentials': '' });
    const env: Record<string, string> = { HOME: home, CODEX_HOME: join(home, '.codex') };
    const subject = join(home, 'subject.txt');
    const data = valid ? Buffer.from(candidate) : invalid;
    if (source === 'Google text' || source === 'Google JSON') {
      const json = source === 'Google JSON';
      const format = json ? { type: 'json', subject_token_field_name: 'subject' } : { type: 'text' };
      await writeFile(subject, json ? Buffer.concat([Buffer.from('{"subject":"'), data, Buffer.from('"}')]) : data);
      const account = join(home, 'account.json');
      await writeFile(account, JSON.stringify({ type: 'external_account', credential_source: { file: subject, format } }));
      env.GOOGLE_APPLICATION_CREDENTIALS = account;
    } else if (source === 'AWS web identity') {
      env.AWS_WEB_IDENTITY_TOKEN_FILE = subject;
      await writeFile(subject, data);
    } else {
      const file = join(home, '.aws', source === 'AWS profile config' ? 'config' : 'credentials');
      await writeFile(file, Buffer.concat([Buffer.from('[default]\naws_secret_access_key='), data]));
    }
    const message = `Memo=${candidate}.`;
    assert.deepEqual(await publishedMessageBatch({}, env, [message]), [valid ? 'Memo=[REDACTED].' : message]);
  });
}
