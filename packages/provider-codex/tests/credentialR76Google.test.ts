// ------------------------------------------------------------------------------------------------
//                credentialR76Google.test.ts - Review 53 B's Google and gcloud findings through the public driver, at every placement - Dependencies: credentialReferenceSources, redactedLayerReplay
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { layers } from './support/redactedLayerReplay.js';

const sample = 'test-value-0000-r76-google';
const ordinary = 'test-value-0001-r76-unused';
const marker = '[REDACTED]';
const messages = (values: readonly string[]) => values.map((value) => '<' + value + '>');
const workload = '//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/test/providers/fixture';
const workforce = '//iam.googleapis.com/locations/global/workforcePools/test/providers/fixture';
const external = { type: 'external_account', audience: workload, token_url: 'http://127.0.0.1:9/token', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt' };
const user = { type: 'authorized_user', client_id: 'fixture', client_secret: ordinary, refresh_token: sample };
const impersonation = 'http://127.0.0.1:9/v1/projects/-/serviceAccounts/fixture@example.invalid:generateAccessToken';

const adc = '.config/gcloud/application_default_credentials.json';
const named = '.config/gcloud/configurations/config_default';
const installed = 'fixture-sdk/properties';
const ROUTES = ['provider', 'environment', 'ADC', 'override', 'named override', 'installation override'] as const;

/** A home whose Google account file `account` names sits at `route`, as the r69 readers test places it. */
async function placed(t: test.TestContext, route: (typeof ROUTES)[number], files: Record<string, string> = {}) {
  const home = await layers(t, { 'fixture-sdk/bin/gcloud': '', [named]: '', [adc]: '{}', [installed]: '', ...files });
  const account = join(home, route === 'ADC' ? adc : 'account.json');
  const env: Record<string, string> = { HOME: home, CODEX_HOME: join(home, '.codex') };
  const config = route === 'provider' || route === 'installation override'
    ? { model_providers: { fixture: { name: 'fixture', project_id: 'fixture', ...(route === 'provider' ? { credential_file: account } : {}) } } } : {};
  if (route === 'environment') env.GOOGLE_APPLICATION_CREDENTIALS = account;
  if (route === 'override') env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE = account;
  if (route === 'named override') await writeFile(join(home, named), '[auth]\ncredential_file_override = ' + account);
  if (route === 'installation override') {
    env.PATH = join(home, 'fixture-sdk/bin');
    await writeFile(join(home, installed), '[auth]\ncredential_file_override = ' + account);
  }
  return { home, env, config, write: (record: object | string) => writeFile(account, typeof record === 'string' ? record : JSON.stringify(record)) };
}

// ------------------------------------------------------------------------------------------------
//                A Number in a Credential Field Is Sent as Python's str()
// ------------------------------------------------------------------------------------------------

// google-auth sends these through urlencode or Basic "%s:%s", which apply str(): an integer's exact digits, a float's repr.
for (const route of ROUTES) test('a numeric Google credential field is learned as google-auth sends it, through ' + route, async (t) => {
  const { home, env, config, write } = await placed(t, route, { subject: '{"token":31415926535897932384}',
    cache: '{"version":1,"success":true,"expiration_time":4102444800,"token_type":"urn:ietf:params:oauth:token-type:jwt","id_token":27182818284590452353}' });
  const allowed = { ...env, GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' };
  const account = (fields: string) => '{' + Object.entries(external).map(([name, value]) => JSON.stringify(name) + ':' + JSON.stringify(value)).join(',') + ',' + fields + '}';
  for (const [label, record, probes] of [
    ['authorized user', '{"type":"authorized_user","client_id":"fixture","client_secret":1.25e-7,"refresh_token":12345678901234567890}',
      ['12345678901234567890', '1.25e-07']],
    ['external account secret and JSON subject', account('"client_secret":98765432109876543210,"credential_source":{"file":'
      + JSON.stringify(join(home, 'subject')) + ',"format":{"type":"json","subject_token_field_name":"token"}}'), ['98765432109876543210', '31415926535897932384']],
    ['executable token', account('"credential_source":{"executable":{"command":"fixture","output_file":' + JSON.stringify(join(home, 'cache')) + '}}'),
      ['27182818284590452353']],
    ['impersonated user', '{"type":"impersonated_service_account","service_account_impersonation_url":' + JSON.stringify(impersonation)
      + ',"source_credentials":{"type":"authorized_user","client_id":"fixture","client_secret":"fixture","refresh_token":11223344556677889900}}',
      ['11223344556677889900']],
  ] as const) await t.test(label, async () => {
    await write(record);
    assert.deepEqual(await publishedMessageBatch(config, allowed, messages(probes)), messages(probes.map(() => marker)));
  });
});

// ------------------------------------------------------------------------------------------------
//                Records google-auth's Constructors Refuse Teach Nothing
// ------------------------------------------------------------------------------------------------

for (const route of ROUTES) test('a Google record its constructor refuses teaches nothing, through ' + route, async (t) => {
  const { home, env, config, write } = await placed(t, route, { subject: sample });
  const subject = { file: join(home, 'subject') };
  const cases = [
    ['control: workload account', { ...external, client_secret: ordinary, credential_source: subject }, [marker, marker]],
    ['workforce user project on a workload audience', { ...external, client_secret: ordinary, workforce_pool_user_project: 'fixture', credential_source: subject }, [sample, ordinary]],
    ['control: workforce user project on a workforce audience', { ...external, audience: workforce, workforce_pool_user_project: 'fixture', credential_source: subject }, [marker, ordinary]],
    ['non-string audience', { ...external, audience: 1, credential_source: subject }, [sample, ordinary]],
    ['non-string universe domain', { ...external, universe_domain: null, credential_source: subject }, [sample, ordinary]],
    ['record supplier beside a credential source', { ...external, client_secret: ordinary, subject_token_supplier: false, credential_source: subject }, [sample, ordinary]],
    ['control: null record supplier', { ...external, subject_token_supplier: null, credential_source: subject }, [marker, ordinary]],
    ['no source and no supplier', { ...external, client_secret: ordinary }, [sample, ordinary]],
    ['empty file name', { ...external, client_secret: ordinary, credential_source: { file: '' } }, [sample, ordinary]],
    ['control: complete authorized user', user, [marker, marker]],
    ['authorized user without client_id', { ...user, client_id: undefined }, [sample, ordinary]],
    ['unparseable expiry', { ...user, expiry: 'not-a-date' }, [sample, ordinary]],
    ['expiry on February 30', { ...user, expiry: '2030-02-30T00:00:00Z' }, [sample, ordinary]],
    ['leap second expiry', { ...user, expiry: '2016-12-31T23:59:60Z' }, [sample, ordinary]],
    ['non-string expiry', { ...user, expiry: 1 }, [sample, ordinary]],
    ['control: parseable expiry', { ...user, expiry: '2030-01-01t00:00:00.5Z' }, [marker, marker]],
    ['control: falsy expiry', { ...user, expiry: 0 }, [marker, marker]],
    ['impersonation of a refused user', { type: 'impersonated_service_account', service_account_impersonation_url: impersonation,
      source_credentials: { ...user, expiry: 'not-a-date' } }, [sample, ordinary]],
    ['impersonation URL without a target', { type: 'impersonated_service_account', service_account_impersonation_url: 'http://127.0.0.1:9/token',
      source_credentials: user }, [sample, ordinary]],
    ['control: impersonation of a user', { type: 'impersonated_service_account', service_account_impersonation_url: impersonation,
      source_credentials: user }, [marker, marker]],
  ] as const;
  for (const [label, record, expected] of cases) await t.test(label, async () => {
    await write(record);
    assert.deepEqual(await publishedMessageBatch(config, env, messages([sample, ordinary])), messages(expected));
  });
});

// ------------------------------------------------------------------------------------------------
//                The Identity Pool's Certificate Key Is the First Block OpenSSL Reads
// ------------------------------------------------------------------------------------------------

const certificate = '-----BEGIN CERTIFICATE-----\ntest-value-0000-r76-chain\n-----END CERTIFICATE-----\n';
const first = '-----BEGIN PRIVATE KEY-----\n' + sample + '\n-----END PRIVATE KEY-----';
const second = '-----BEGIN EC PRIVATE KEY-----\n' + ordinary + '\n-----END EC PRIVATE KEY-----';

for (const route of ROUTES) test('an identity pool hands its key file to the TLS stack, which loads the first block, through ' + route, async (t) => {
  const { home, env, config, write } = await placed(t, route, { 'cert.pem': certificate, 'key.pem': first + '\n' + second + '\n',
    '.config/gcloud/certificate_config.json': '' });
  const certificateConfig = join(home, '.config/gcloud/certificate_config.json');
  await writeFile(certificateConfig, JSON.stringify({ cert_configs: { workload: { cert_path: join(home, 'cert.pem'), key_path: join(home, 'key.pem') } } }));
  const mtls = { ...external, subject_token_type: 'urn:ietf:params:oauth:token-type:mtls' };
  for (const [label, source, expected] of [
    ['configured location', { certificate_config_location: certificateConfig }, [marker, second]],
    ['default configuration', { use_default_certificate_config: true }, [marker, second]],
    // Without an identity pool, the client mTLS configuration takes the file through _extract_private_key: one block only.
    ['control: client mTLS configuration alone', undefined, [first, second]],
  ] as const) await t.test(label, async () => {
    await write(source === undefined ? {} : { ...mtls, credential_source: { certificate: source } });
    assert.deepEqual(await publishedMessageBatch(config, env, messages([first, second])), messages(expected));
  });
});

// ------------------------------------------------------------------------------------------------
//                gcloud Properties: RawConfigParser Right-Strips a Multiline Value
// ------------------------------------------------------------------------------------------------

for (const path of [named, installed]) test('gcloud keeps the line feed before a continuation-line value in ' + path, async (t) => {
  const token = 'test-value-0000-r76-token-contents';
  const home = await layers(t, { 'fixture-sdk/bin/gcloud': '', [named]: '', [installed]: '', token });
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), PATH: join(home, 'fixture-sdk/bin') };
  const config = { model_providers: { fixture: { name: 'fixture', project_id: 'fixture' } } };
  const file = join(home, 'token');
  for (const [label, properties, probe, expected] of [
    ['password at the floor', '[proxy]\npassword =\n  tv-0000\n', 'tv-0000', marker],
    ['control: password below the floor', '[proxy]\npassword = tv-0000\n', 'tv-0000', 'tv-0000'],
    ['token path gcloud cannot open', '[auth]\naccess_token_file =\n  ' + file + '\n', token, token],
    ['control: token path on its line', '[auth]\naccess_token_file = ' + file + '\n  \n', token, marker],
  ] as const) await t.test(label, async () => {
    await writeFile(join(home, path), properties);
    assert.deepEqual(await publishedMessageBatch(config, env, messages([probe])), messages([expected]));
  });
});
