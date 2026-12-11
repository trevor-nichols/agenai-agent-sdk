import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { layers } from './support/redactedLayerReplay.js';

const sample = 'test-value-0000-selected';
const ordinary = 'test-value-0001-unused';
const marker = '[REDACTED]';
const fakeEndpoint = 'http://127.0.0.1:9/subject';
const external = {
  type: 'external_account', token_url: fakeEndpoint,
  audience: '//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/test/providers/fake',
  subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
};
const authorized = { type: 'authorized_user', client_id: 'fixture', client_secret: 'test-value-0002', refresh_token: 'test-value-0003' };
const messages = (values: readonly string[]) => values.map((value) => '<' + value + '>');
const environment = (home: string) => ({ HOME: home, CODEX_HOME: join(home, '.codex') });

const adc = '.config/gcloud/application_default_credentials.json';
const named = '.config/gcloud/configurations/config_default';
const installed = 'fixture-sdk/properties';
const credentialFile = 'account.json';

for (const route of ['provider', 'environment', 'ADC', 'override', 'named override', 'installation override'] as const) {
  test('Google supplier dispatch, validation and exact reads through ' + route, async (t) => {
    const home = await layers(t, {
      'subject': ordinary, 'subject ': sample, 'plain': sample,
      'json': '{"subject":"test-value-0004-discarded","ordinary":NaN,"subject":"test\\u002dvalue-0000-selected"}',
      'cache': '', 'fixture-sdk/bin/gcloud': '',
      [named]: '', [adc]: '', [installed]: '',
    });
    const env: Record<string, string> = environment(home);
    const config = route === 'provider' || route === 'installation override'
      ? { model_providers: { fixture: { name: 'fixture', project_id: 'fixture',
        ...(route === 'provider' ? { credential_file: join(home, credentialFile) } : {}) } } } : {};
    const account = join(home, route === 'ADC' ? adc : credentialFile);
    if (route !== 'ADC') await writeFile(join(home, adc), '{}');
    if (route === 'environment') env.GOOGLE_APPLICATION_CREDENTIALS = account;
    if (route === 'override') env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE = account;
    if (route === 'named override') await writeFile(join(home, named), '[auth]\ncredential_file_override = ' + account);
    if (route === 'installation override') {
      env.PATH = join(home, 'fixture-sdk/bin');
      await writeFile(join(home, installed), '[auth]\ncredential_file_override = ' + account);
    }

    const file = join(home, 'plain');
    const cases = [
      ['unselected account', authorized, { file }, [sample, ordinary]],
      ['ambiguous source', external, { file, url: fakeEndpoint }, [sample, ordinary]],
      ['empty format', external, { file, format: { type: '' } }, [marker, ordinary]],
      ['null format type', external, { file, format: { type: null } }, [marker, ordinary]],
      ['unused file headers', external, { file, headers: { 'x-api-key': ordinary } }, [marker, ordinary]],
      ['exact filename', external, { file: join(home, 'subject ') }, [marker, ordinary]],
      ['Python JSON constants and last key', external, { file: join(home, 'json'), format: { type: 'json', subject_token_field_name: 'subject' } }, [marker, ordinary]],
      ['unknown format', external, { file, format: { type: 'unsupported' } }, [sample, ordinary]],
      ['selected URL headers', external, { url: fakeEndpoint, headers: { 'x-api-key': ordinary } }, [sample, marker]],
    ] as const;
    for (const [label, info, source, expected] of cases) {
      await t.test(label, async () => {
        await writeFile(account, JSON.stringify({ ...info, credential_source: source }));
        const written = 'test\\u002dvalue-0000-selected';
        assert.deepEqual(await publishedMessageBatch(config, env, messages([sample, ordinary, written])),
          messages([...expected, label === 'Python JSON constants and last key' ? marker : written]));
      });
    }
  });
}

test('Google executable cache validates response and selects only its token field', async (t) => {
  const home = await layers(t, {});
  const account = join(home, 'account'), output = join(home, 'cache');
  const env = { ...environment(home), GOOGLE_APPLICATION_CREDENTIALS: account, GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' };
  await writeFile(account, JSON.stringify({ ...external, credential_source: { executable: { command: 'fixture', output_file: output } } }));
  const prefix = 'urn:ietf:params:oauth:token-type:';
  const cases = [
    [{ token_type: prefix + 'jwt' }, [marker, ordinary]],
    [{ token_type: prefix + 'id_token' }, [marker, ordinary]],
    [{ token_type: prefix + 'saml2' }, [sample, marker]],
    [{ token_type: prefix + 'saml2', success: false }, [sample, ordinary]],
    [{ token_type: prefix + 'saml2', expiration_time: 1 }, [sample, ordinary]],
    [{ token_type: prefix + 'saml2', expiration_time: undefined }, [sample, ordinary]],
    [{ token_type: prefix + 'saml2', expiration_time: '4102444800' }, [sample, ordinary]],
    [{ token_type: prefix + 'saml2', version: 2 }, [sample, ordinary]],
    [{ token_type: prefix + 'saml2', success: [] }, [sample, ordinary]],
    [{ token_type: prefix + 'saml2', success: [false] }, [sample, marker]],
    [{ token_type: prefix + 'unknown' }, [sample, ordinary]],
  ] as const;
  for (const [fields, expected] of cases) {
    await t.test(JSON.stringify(fields), async () => {
      await writeFile(output, JSON.stringify({ version: 1, expiration_time: 4102444800, success: true,
        id_token: sample, saml_response: ordinary, ...fields }));
      assert.deepEqual(await publishedMessageBatch({}, env, messages([sample, ordinary])), messages(expected));
    });
  }
  assert.deepEqual(await publishedMessageBatch({}, { ...env, GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '0' },
    messages([sample, ordinary])), messages([sample, ordinary]));
});

test('environments TOML learns only after whole-file validation', async (t) => {
  const home = await layers(t, { '.codex/environments.toml': '' });
  const path = join(home, '.codex', 'environments.toml');
  const remote = '[[environments]]\nid="cloud"\nurl="wss://127.0.0.1:9"\n';
  const assignment = 'auth_bearer_token="' + sample + '"';
  const local = '[[environments]]\nid="fixture"\nprogram="fixture"\nargs=[\n  "fixture",\n]\n';
  const cases = [
    ['multiline array', local + remote + assignment, marker],
    ['Unicode comment', remote + assignment + ' # ordinary\u2028comment\u2029more', marker],
    ['duplicate assignment', remote + assignment + '\n' + assignment, sample],
    ['late syntax error', remote + assignment + '\n!invalid', sample],
    ['late duplicate table', remote + assignment + '\n[environments.skills]\n[environments.skills]', sample],
    ['late incorrect field type', remote + assignment + '\n' + local.replace('"fixture",', '1,'), sample],
    ['late unsupported transport', remote + assignment + '\n' + local.replace('program="fixture"', 'url="https://127.0.0.1:9"'), sample],
    ['late duplicate environment ID', remote + assignment + '\n' + local.replace('id="fixture"', 'id="cloud"'), sample],
  ] as const;
  for (const [label, content, expected] of cases) {
    await t.test(label, async () => {
      await writeFile(path, content + '\n');
      assert.deepEqual(await publishedMessageBatch({}, environment(home), messages([sample])), messages([expected]));
    });
  }
});

for (const path of [named, installed]) test('gcloud rejects an empty property name in ' + path, async (t) => {
  const home = await layers(t, { 'fixture-sdk/bin/gcloud': '', [path]: '' });
  const env = { ...environment(home), PATH: join(home, 'fixture-sdk/bin') };
  const config = { model_providers: { fixture: { name: 'fixture', project_id: 'fixture' } } };
  for (const suffix of ['=ordinary=field', ':ordinary=field', 'ordinary=field']) {
    await writeFile(join(home, path), '[proxy]\npassword=' + sample + '\n' + suffix);
    assert.deepEqual(await publishedMessageBatch(config, env, messages([sample])),
      messages([suffix.startsWith('ordinary') ? marker : sample]), suffix);
  }
});

for (const route of ['environment', named, installed]) test('gcloud retains both whole trim readings through ' + route, async (t) => {
  const trimmed = '\u001c' + sample + '\u001d';
  const raw = ' ' + trimmed + ' ';
  const home = await layers(t, { 'token': raw, [installed]: '', [named]: '', 'fixture-sdk/bin/gcloud': '' });
  const path = join(home, 'token');
  const env = { ...environment(home), PATH: join(home, 'fixture-sdk/bin'),
    ...(route === 'environment' ? { CLOUDSDK_AUTH_ACCESS_TOKEN_FILE: path } : {}) };
  if (route !== 'environment') await writeFile(join(home, route), '[auth]\naccess_token_file=' + path);
  const config = { model_providers: { fixture: { name: 'fixture', project_id: 'fixture' } } };
  assert.deepEqual(await publishedMessageBatch(config, env, messages([raw, trimmed, sample])), messages([marker, marker, marker]));
});

test('Google validates the certificate chain, and the identity pool uses the first private-key block', async (t) => {
  const certificate = '-----BEGIN CERTIFICATE-----test-value-0000-public-----END CERTIFICATE-----';
  const key = '-----BEGIN PRIVATE KEY-----test-value-0000-selected-----END PRIVATE KEY-----';
  const decoyKey = '-----BEGIN PRIVATE KEY-----test-value-0001-unused-----END PRIVATE KEY-----';
  const home = await layers(t, { 'cert.pem': '', 'key.pem': '', 'account.json': '', 'certificate.json': '' });
  const path = (name: string) => join(home, name);
  await writeFile(path('account.json'), JSON.stringify({ ...external,
    credential_source: { certificate: { certificate_config_location: path('certificate.json') } } }));
  await writeFile(path('certificate.json'), JSON.stringify({ cert_configs: { workload: { cert_path: path('cert.pem'), key_path: path('key.pem') } } }));
  const env = { ...environment(home), GOOGLE_APPLICATION_CREDENTIALS: path('account.json') };
  for (const [label, chain, contents, want] of [
    ['broken chain', certificate + '\n-----BEGIN CERTIFICATE-----', key, key],
    // The identity pool hands the key path to ssl.load_cert_chain, which loads the first block.
    ['two key blocks', certificate, key + '\n' + decoyKey, marker],
    ['valid PEM pair', certificate, key, marker],
  ] as const) {
    await t.test(label, async () => {
      await writeFile(path('cert.pem'), chain);
      await writeFile(path('key.pem'), contents);
      assert.deepEqual(await publishedMessageBatch({}, env, messages([certificate, key])), messages([certificate, want]));
    });
  }
});

test('a config layer validates the complete TOML and uses the literal string spelling', async (t) => {
  const file = '.codex/config.toml';
  const raw = 'test-value-0000\\n\r\nliteral';
  const built = '[otel.exporter.otlp-http.headers]\nx-api-key = ' + "'''" + raw + "'''\n";
  const home = await layers(t, { [file]: built });
  const config = { otel: { exporter: { 'otlp-http': { headers: { 'x-api-key': '[redacted]' } } } } };
  const origins = { 'otel.exporter.otlp-http.headers.x-api-key': { name: { type: 'user', file: join(home, file) } } };
  const probes = messages([raw, raw.replace('\r\n', '\n')]);
  assert.deepEqual(await publishedMessageBatch(config, environment(home), probes, origins), messages([marker, marker]));
  await writeFile(join(home, file), built + 'invalid TOML');
  assert.deepEqual(await publishedMessageBatch(config, environment(home), probes, origins), probes);
});
