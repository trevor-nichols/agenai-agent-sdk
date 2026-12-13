// ------------------------------------------------------------------------------------------------
//                credentialNonStringFields.test.ts - A non-string credential field is learned as its consumer converts and writes it (item 6, reviews 46 B and 13 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const digits = '1234567890123';
const pastDouble = '12345678901234567891';
const sentDouble = String(Number(pastDouble));
const npmrc = (value: string) => ({ 'home/.npmrc': `//registry.npmjs.org/:_authToken=${value}\n` });
const awsConfig = '[default]\nsso_start_url = https://fixture.invalid/start\nsso_region = us-east-1\nsso_account_id = 000000000000\nsso_role_name = fixture\n';
const ssoCache = (accessToken: string) => ({ 'home/.aws/config': awsConfig,
  'home/.aws/sso/cache/fixture.json': `{"accessToken":${accessToken},"expiresAt":"2099-01-01T00:00:00Z"}` });
const adc = (document: string) => ({ 'home/.config/gcloud/application_default_credentials.json': document });
const external = { type: 'external_account', audience: 'fixture-audience', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt' };
const urlSource = (headers: unknown) => adc(JSON.stringify({ ...external, credential_source: { url: 'http://127.0.0.1:1/subject', headers } }));
const show = (...values: readonly string[]) => values.map((value) => `<${value}>`).join(' ');

type Row = Readonly<{ label: string; files: Readonly<Record<string, string>>; say: string; want: string }>;
const row = (label: string, files: Row['files'], said: readonly string[], masked: readonly boolean[] = said.map(() => true)): Row =>
  ({ label, files, say: `Show ${show(...said)} today.`, want: `Show ${show(...said.map((value, at) => masked[at] ? '[REDACTED]' : value))} today.` });

const rows: readonly Row[] = [
  row('npm control: a string _authToken', npmrc('test-value-0000-npm-token'), ['test-value-0000-npm-token']),
  row('npm: a single-quoted number npm sends as Bearer digits', npmrc(`'${digits}'`), [digits]),
  row('npm: a single-quoted array npm sends comma-joined, and the JSON the file wrote',
    npmrc(`'["test-value-0000-first","test-value-0000-second"]'`),
    ['test-value-0000-first,test-value-0000-second', '["test-value-0000-first","test-value-0000-second"]']),
  row('npm: a number past 2^53 is sent as its double and written as its literal', npmrc(`'${pastDouble}'`), [sentDouble, pastDouble]),
  row('AWS SSO control: a string cached accessToken', ssoCache('"test-value-0000-sso-access"'), ['test-value-0000-sso-access']),
  row('AWS SSO: a numeric accessToken the header serializer sends as its digits', ssoCache(digits), [digits]),
  row('AWS SSO: a number past 2^53 is sent as its double and written as its literal', ssoCache(pastDouble), [sentDouble, pastDouble]),
  row('Google: a refresh token past 2^53 is sent as its double and written as its literal',
    adc(`{"type":"authorized_user","client_id":"fixture-id","client_secret":"test-value-0000-secret","refresh_token":${pastDouble}}`),
    [sentDouble, pastDouble]),
  row('Google: a one-element array resource manager URL is converted and its query learned',
    adc(JSON.stringify({ ...external, cloud_resource_manager_url: ['http://127.0.0.1:1/projects?key=test-value-0000-resource'],
      credential_source: { file: 'subject' } })), ['test-value-0000-resource']),
  row('Google: header names matching in any case are sent joined with a comma and a space',
    urlSource([['X-Api-Key', 'test-value-0000-first'], ['x-api-key', 'test-value-0000-second']]),
    ['test-value-0000-first, test-value-0000-second']),
  row('Google: a numeric header value Headers converts', urlSource({ 'X-Api-Key': Number(digits) }), [digits]),
  row('Google: a key object hands Sign.sign its key and passphrase',
    adc(JSON.stringify({ type: 'service_account', client_email: 'fixture@example.invalid',
      private_key: { key: 'test-value-0000-object-key', passphrase: 'test-value-0000-passphrase' } })),
    ['test-value-0000-object-key', 'test-value-0000-passphrase']),
  row('Google: a non-string subject field name indexes the JSON as its string, and the token is sent form-encoded',
    { ...adc(JSON.stringify({ ...external, credential_source: { file: 'subject', format: { type: 'json', subject_token_field_name: 5 } } })),
      'work/subject': JSON.stringify({ 5: 'test-value-0000+saml/assertion==' }) },
    ['test-value-0000+saml/assertion==', 'test-value-0000%2Bsaml%2Fassertion%3D%3D']),
];

for (const { label, files, say, want } of rows) {
  test(label, async () => {
    const root = mkdtempSync(join(tmpdir(), 'opencode-nonstring-'));
    const home = join(root, 'home');
    const work = join(root, 'work');
    const config = join(home, '.config');
    mkdirSync(config, { recursive: true });
    mkdirSync(work);
    try {
      for (const [name, text] of Object.entries(files)) {
        const path = join(root, name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
      }
      const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_nonstring', ordinal: 0 };
      const harness = await createOpenCodeHarness({ config: [{ type: 'document', info: {} }],
        events: [openCodeSyntheticTurn([
          { event: { type: 'session.text.started', data: message } },
          { event: { type: 'session.text.delta', data: { ...message, delta: say } } },
          { event: { type: 'session.text.ended', data: { ...message, text: say } } },
        ])],
      }, { driverConfiguration: { credentials: 'harness-login', env: { HOME: home, XDG_CONFIG_HOME: config, PATH: process.env.PATH ?? '/usr/bin:/bin',
        OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true' } } });
      try {
        const { events } = await collectOpenCodeTurn(await harness.createSession(undefined, work), openCodeTurn('Show the example.'));
        assert.deepEqual(events.flatMap((event) => event.type === 'turn.completed' ? [event.payload.outcome] : []), ['completed']);
        assert.equal(events.some((event) => event.type === 'runtime.warning' && event.payload.code === 'opencode_credential_read_late'), false);
        assert.equal(events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join(''), want);
      } finally {
        await harness.dispose();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('the values the application hands the provider are rejected at its boundary unless they are strings', () => {
  for (const input of [{ env: { ANTHROPIC_API_KEY: Number(digits) } }, { credentials: { providerEnv: { ANTHROPIC_API_KEY: Number(digits) } } },
    { server: { kind: 'attach', url: [new URL('http://127.0.0.1:1')] } },
    { server: { kind: 'attach', url: 'http://127.0.0.1:1', password: Number(digits) } }]) {
    assert.throws(() => parseOpenCodeInstanceConfiguration(input), JSON.stringify(input));
  }
});
