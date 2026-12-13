import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { readCodexGoogleCredentials } from '../src/node/googleCredentials.js';
import { layers } from './support/redactedLayerReplay.js';

type Input =
  | { format: 'properties' | 'text'; bytes: string | Buffer }
  | { format: 'json'; bytes: string | Buffer; key: string };

const fake = 'test-value-0000';
const invalidUtf8 = Buffer.from([0xff, 0xc3, 0x28]);
const whitespace = ['\n', '\r\n', '\r', '\u2028', '\u2029', '\u0085', '\ufeff', '\u200b', '\u2060', '\u001c', '\u000b', '\u{e0020}'];
const option = 'password';

function generatedCases(): Input[] {
  return [
    ...whitespace.flatMap((edge): Input[] => [
      { format: 'text', bytes: edge + fake + edge },
      { format: 'text', bytes: fake + edge + fake },
      { format: 'json', key: edge, bytes: JSON.stringify({ [edge]: fake + edge, ordinary: fake }) },
      { format: 'properties', bytes: `[proxy]\n${option} = ${edge}${fake}${edge}\n` },
      { format: 'properties', bytes: `[proxy]\n[foo${edge}bar]\n${option}=${fake}\n` },
    ]),
    ...['', ' ', '__proto__', 'constructor', 'subjeKt', 'a.b', 'field[]', 'with"quote', 'with\\slash', '😀'].map((key): Input =>
      ({ format: 'json', key, bytes: JSON.stringify({ [key]: fake }) })),
    ...['', 'proxy', 'Proxy', ' proxy ', ']', 'b] # trailing', '\u2028'].map((name): Input =>
      ({ format: 'properties', bytes: `[proxy]\n[${name}]\n${option}=${fake}\n` })),
    ...['[DEFAULT]\npassword=test-value-0000\n[proxy]', '[proxy]\npassword=test-value-0000\n=invalid',
      '[proxy]\npassword=test-value-0000\nmalformed', '[proxy]\nPASSWORD=test-value-0000\npassword=test-value-0001',
      '[proxy]\r\npassword=test-value-0000\r\n  test-value-0001\r\n; comment\r\n\r\n  test-value-0002'].map((bytes): Input =>
      ({ format: 'properties', bytes })),
    { format: 'text', bytes: '' },
    { format: 'text', bytes: invalidUtf8 },
    { format: 'json', key: 'subject', bytes: '{"subject":""}' },
    { format: 'json', key: 'missing', bytes: JSON.stringify({ subject: fake }) },
    { format: 'json', key: '', bytes: '{"":"' + fake + '",}' },
    { format: 'json', key: 'subject', bytes: Buffer.concat([Buffer.from('{"subject":"'), invalidUtf8, Buffer.from('"}')]) },
    { format: 'properties', bytes: Buffer.concat([Buffer.from('[proxy]\npassword=' + fake), invalidUtf8]) },
  ];
}

test('Google subject and gcloud properties readers agree with Python on the same offline file bytes', async (t) => {
  const workspace = await layers(t, {});
  const fixtures = [];
  const provider: (string | null)[] = [];
  for (const [index, input] of generatedCases().entries()) {
    const home = join(workspace, String(index));
    const config = join(home, 'configurations');
    const account = join(home, 'account.json');
    const path = input.format === 'properties' ? join(config, 'config_default') : join(home, 'subject');
    await mkdir(config, { recursive: true });
    await writeFile(path, input.bytes);
    if (input.format !== 'properties') {
      const format = input.format === 'json' ? { type: 'json', subject_token_field_name: input.key } : { type: 'text' };
      await writeFile(account, JSON.stringify({ type: 'external_account', credential_source: { file: path, format } }));
    }
    const env = { HOME: home, CLOUDSDK_CONFIG: home };
    const credentials = await readCodexGoogleCredentials(env, input.format === 'properties' ? [] : [account], home, AbortSignal.timeout(10_000));
    assert.ok(credentials.values.length <= 1, `one selected value for case ${index}`);
    provider.push(credentials.values[0]?.text ?? null);
    fixtures.push({ format: input.format, path, ...(input.format === 'json' ? { key: input.key } : {}) });
  }

  const manifest = join(workspace, 'manifest.json');
  await writeFile(manifest, JSON.stringify(fixtures));
  const script = fileURLToPath(new URL('./support/credentialPythonReference.py', import.meta.url));
  const { stdout } = await promisify(execFile)('/usr/bin/python3', ['-I', '-B', script, manifest],
    { env: { HOME: workspace, CODEX_HOME: join(workspace, '.codex'), PATH: '/usr/bin:/bin' } });
  const expected: (string | null)[] = JSON.parse(stdout);
  assert.equal(expected.length, provider.length);
  for (const [index, fixture] of fixtures.entries()) {
    assert.equal(provider[index], expected[index], `${index}: ${fixture.format} ${JSON.stringify('key' in fixture ? fixture.key : undefined)}`);
  }
  t.diagnostic(`${fixtures.length} file inputs`);
});
