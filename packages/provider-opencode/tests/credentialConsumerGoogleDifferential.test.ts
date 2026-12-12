import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openCodeGoogleCredentials } from '../src/node/ambient/google.js';
import { CREDENTIAL_FIXTURE_CERTIFICATE } from './support/credentialSourceFixtures.js';
import { consumers, type Account, type Consumers, type NativeAccount } from './support/credentialConsumers.js';

test('Google ADC observations agree with GoogleAuth.fromJSON and its offline file supplier', { skip: !consumers }, async () => {
  assert.ok(consumers);
  const oracle: Consumers = consumers;
  const directory = mkdtempSync(join(tmpdir(), 'opencode-consumer-google-'));
  const subject = 'test-value-0000-file-body';
  const refresh = 'test-value-0000-refresh';
  const key = 'test-value-0000-jwt-key';
  const file = { file: join(directory, 'subject.json') };
  const external = { type: 'external_account', audience: '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/q',
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt' };
  const user = { type: 'authorized_user', client_id: 'fake', client_secret: 'fake', refresh_token: refresh };
  const impersonation = { type: 'impersonated_service_account',
    service_account_impersonation_url: 'http://127.0.0.1:1/serviceAccounts/fixture:generateAccessToken' };
  const aws = { environment_id: 'aws1', regional_cred_verification_url: 'http://127.0.0.1:1/verify' };
  const rows: readonly (readonly [string, Account, string])[] = [
    ['valid OAuth client', { ...user, credential_source: file, private_key: key }, 'UserRefreshClient'],
    ['OAuth rejects missing client id', { ...user, client_id: '', credential_source: file }, 'rejected'],
    ['fallback JWT uses its key', { ...user, type: 'fixture_jwt', client_email: 'fixture@example.invalid', private_key: key, credential_source: file }, 'JWT'],
    ['OAuth constructor ignores transporter in stored JSON', { ...user, transporter: {} }, 'UserRefreshClient'],
    ['JWT rejects missing email', { type: 'service_account', private_key: key, credential_source: file }, 'rejected'],
    ['external authorized user ignores source', { ...user, type: 'external_account_authorized_user', credential_source: file }, 'ExternalAccountAuthorizedUserClient'],
    ['external authorized user rejects its transporter', { ...user, type: 'external_account_authorized_user', transporter: {} }, 'rejected'],
    ['identity pool rejects its transporter before following a file', { ...external, transporter: {}, credential_source: { file: directory } }, 'rejected'],
    ['identity pool permits the transporter with disabled interceptors', { ...external, transporter: {},
      useAuthRequestParameters: false, credential_source: file }, 'IdentityPoolClient'],
    ['impersonation uses an accepted nested file client', { ...impersonation, source_credentials: { ...external, credential_source: file } }, 'Impersonated'],
    ['impersonation rejects a transporter before using the nested file', { ...impersonation, transporter: {},
      source_credentials: { ...external, credential_source: { file: directory } } }, 'rejected'],
    ['impersonation rejects an incompatible universe before using a nested credential', { ...impersonation, universe_domain: 'fixture.invalid',
      source_credentials: user }, 'rejected'],
    ['identity pool file', { ...external, credential_source: { ...file, format: { type: 'json', subject_token_field_name: ' ' } } }, 'IdentityPoolClient'],
    ['identity pool text via source alias', { ...external, credentialSource: file }, 'IdentityPoolClient'],
    ['identity pool rejects missing audience', { ...external, audience: undefined, credential_source: file }, 'rejected'],
    ['identity pool rejects missing selector', { ...external, credential_source: { ...file, format: { type: 'json' } } }, 'rejected'],
    ['identity pool rejects invalid format', { ...external, credential_source: { ...file, format: { type: 'fixture' } } }, 'rejected'],
    ['identity pool rejects conflicting file and URL', { ...external, credential_source: { ...file, url: 'http://127.0.0.1:1/token' } }, 'rejected'],
    ['rejected source never opens its directory as a file', { ...external,
      credential_source: { file: directory, url: 'http://127.0.0.1:1/token' } }, 'rejected'],
    ['identity pool rejects conflicting file and certificate', { ...external, credential_source: { ...file, certificate: { use_default_certificate_config: true } } }, 'rejected'],
    ['identity pool rejects conflicting programmatic supplier', { ...external, credential_source: file, subject_token_supplier: {} }, 'rejected'],
    ['AWS supplier ignores a file', { ...external, credential_source: { ...file, ...aws } }, 'AwsClient'],
    ['AWS rejects a supplier alongside a source', { ...external, aws_security_credentials_supplier: {},
      credential_source: { ...file, ...aws } }, 'rejected'],
    ['AWS rejects unsupported environment', { ...external, credential_source: { ...file, ...aws, environment_id: 'aws2' } }, 'rejected'],
    ['executable rejects missing command', { ...external, credential_source: { ...file, executable: { output_file: file.file } } }, 'rejected'],
    ['executable rejects an unsplittable command before reading its cache', { ...external, credential_source: {
      executable: { command: ' \t "', output_file: directory },
    } }, 'rejected'],
    ['executable rejects an uncoercible timeout before reading its cache', { ...external, credential_source: {
      executable: { command: 'fixture-command', timeout_millis: { toString: null }, output_file: directory },
    } }, 'rejected'],
  ];
  try {
    const json = JSON.stringify({ ' ': subject });
    writeFileSync(file.file, json);
    const adc = join(directory, 'adc.json');
    for (const [name, account, kind] of rows) {
      writeFileSync(adc, JSON.stringify(account));
      let client: NativeAccount | undefined;
      try {
        client = oracle.readGoogleAccount(account);
      } catch {
        // The constructor rejection is itself an observed result.
      }
      assert.equal(client?.constructor.name ?? 'rejected', kind, name);
      const credential: unknown = kind === 'UserRefreshClient' ? client?.credentials.refresh_token
        : kind === 'ExternalAccountAuthorizedUserClient' ? client?.refreshToken : client?.key;
      const native: string[] = typeof credential === 'string' ? [credential] : [];
      const supplier = client?.sourceClient ?? client;
      if (supplier?.credentialSourceType === 'file') {
        assert.ok(supplier.retrieveSubjectToken);
        native.push(await supplier.retrieveSubjectToken());
      }
      const result = await openCodeGoogleCredentials({ cwd: directory, env: { GOOGLE_APPLICATION_CREDENTIALS: adc,
        GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' } }, false);
      const protectedValues = result.observations.flatMap(({ value }) =>
        typeof value === 'string' && (value === subject || value === json || value === refresh || value === key) ? [value] : []);
      assert.deepEqual(protectedValues, native, name);
      assert.equal(result.unread, 0, name);
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});


test('Google supplier reads follow native cache selection and certificate order offline', { skip: !consumers }, async () => {
  assert.ok(consumers);
  const oracle = consumers;
  const cwd = mkdtempSync(join(tmpdir(), 'opencode-consumer-supplier-'));
  const path = (name: string) => join(cwd, name);
  const adc = path('adc.json');
  const cache = path('cache.json');
  const read = () => openCodeGoogleCredentials({ cwd, env: { GOOGLE_APPLICATION_CREDENTIALS: adc,
    GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' } }, false);
  const external = { type: 'external_account', audience: 'fixture-audience' };
  const write = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value));
  try {
    const account = { ...external, credential_source: { executable: { command: '"fixture command"', output_file: cache } } };
    write(adc, account);
    const client = oracle.readGoogleAccount(account);
    assert.equal(client.credentialSourceType, 'executable');
    assert.ok(client.handler);
    for (const [type, success, expected] of [
      ['id_token', true, 'test-value-0000-oidc'],
      ['saml2', true, 'test-value-0000-saml'],
      ['id_token', false, undefined],
    ] as const) {
      write(cache, { version: 1, success, expiration_time: Math.floor(Date.now() / 1_000) + 3_600,
        token_type: 'urn:ietf:params:oauth:token-type:' + type,
        id_token: 'test-value-0000-oidc', saml_response: 'test-value-0000-saml', code: 'fixture', message: 'fixture' });
      const cached = await client.handler.retrieveCachedResponse();
      assert.equal(cached?.subjectToken, expected);
      assert.deepEqual((await read()).observations.map(({ value }) => value), expected ? [expected] : []);
    }

    const config = path('cert-config.json');
    const certificate = path('certificate.pem');
    const fromCertificate = { ...external, credential_source: { certificate: { certificate_config_location: config } } };
    write(adc, fromCertificate);
    // Opening this directory as the key increments the observer's unread count.
    write(config, { cert_configs: { workload: { cert_path: certificate, key_path: cwd } } });
    const supplier = oracle.readGoogleAccount(fromCertificate);
    assert.equal(supplier.credentialSourceType, 'certificate');
    assert.ok(supplier.retrieveSubjectToken);
    const retrieve = supplier.retrieveSubjectToken.bind(supplier);
    for (const text of [undefined, 'test-value-0000-malformed', CREDENTIAL_FIXTURE_CERTIFICATE]) {
      if (text !== undefined) writeFileSync(certificate, text);
      const valid = text === CREDENTIAL_FIXTURE_CERTIFICATE;
      await assert.rejects(retrieve, valid ? /Failed to read private key file/u : /Failed to read certificate file/u);
      const result = await read();
      assert.deepEqual(result.observations, []);
      assert.equal(result.unread, Number(valid));
    }
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

test('Google refresh forms and JSON spellings use the exact accepted document', { skip: !consumers }, async () => {
  assert.ok(consumers);
  const oracle: Consumers = consumers;
  const cwd = mkdtempSync(join(tmpdir(), 'opencode-consumer-form-'));
  try {
    const rejected = join(cwd, 'rejected.json');
    const read = () => openCodeGoogleCredentials({ cwd, env: { GOOGLE_APPLICATION_CREDENTIALS: rejected, CLOUDSDK_CONFIG: cwd } }, false);
    for (const type of ['authorized_user', 'external_account_authorized_user']) {
      for (const refresh_token of [' test-value-0000/!~+🧪 ', '\ttest-value-0000\n', 'test-value-0000-alphanumeric', 'test-value-0000-\ud800']) {
        const account = { type, client_id: 'fixture', client_secret: ' test-value-0000/secret ', refresh_token,
          token_url: 'http://127.0.0.1:1/token' };
        const form = await oracle.googleRefreshForm(account);
        const nativeField = (name: string) => form.split('&').find((part) => part.startsWith(name + '='))?.slice(name.length + 1);
        const text = JSON.stringify(account);
        writeFileSync(join(cwd, 'application_default_credentials.json'), text);
        const authored = JSON.stringify(refresh_token).replace('test-value', 'test\\u002dvalue');
        const invalid = `{"refresh_token":${authored}} trailing prose`;
        writeFileSync(rejected, invalid);
        await assert.rejects(oracle.readGoogleDocument(invalid), SyntaxError);
        await oracle.readGoogleDocument(text);
        const { observations } = await read();
        assert.equal(observations.some(({ spellings }) => spellings?.some(({ text }) => text === authored.slice(1, -1))), false);
        for (const [name, value] of Object.entries({ refresh_token, client_secret: account.client_secret })) {
          const fields = observations.flatMap((observation) => observation.source === 'googleField' && observation.value === value
            ? [value, ...observation.spellings?.filter((spelling) => spelling.encoding === 'percent').map((spelling) => spelling.text) ?? []] : []);
          const wire = nativeField(name);
          assert.deepEqual(new Set(fields), new Set(wire === undefined ? [value] : [value, wire]), `${type}/${name}`);
        }
      }
    }
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

test('Google token requests send exactly the subject tokens, form fields and Basic pairs the guard protects', { skip: !consumers }, async () => {
  assert.ok(consumers);
  const oracle: Consumers = consumers;
  const cwd = mkdtempSync(join(tmpdir(), 'opencode-consumer-request-'));
  const adc = join(cwd, 'adc.json');
  const subject = join(cwd, 'subject');
  const url = 'http://127.0.0.1:1/token';
  const external = { type: 'external_account', audience: 'fixture-audience', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', token_url: url };
  const json = { file: subject, format: { type: 'json', subject_token_field_name: 'token' } };
  const user = { type: 'external_account_authorized_user', client_secret: ' test-value-0000/secret ', refresh_token: 'test-value-0000-refresh', token_url: url };
  const rows: readonly (readonly [Account, string])[] = [
    [{ ...external, client_id: 'fixture-id', client_secret: ' test-value-0000/secret ', credential_source: { file: subject } }, ' test-value-0000/!~+🧪\n'],
    [{ ...external, credential_source: { file: subject } }, 'test-value-0000-plain'],
    [{ ...external, client_id: 12345, client_secret: 'test-value-0000-secret', credential_source: json }, JSON.stringify({ token: ' test-value-0000/json ' })],
    [{ ...external, credential_source: json }, JSON.stringify({ token: 1234567890123 })],
    [{ ...external, credential_source: json }, JSON.stringify({ token: ['test-value-0000-first', 'test-value-0000/second'] })],
    [user, ''],
    [{ ...user, client_id: 12345678, refresh_token: ' test-value-0000/padded ' }, ''],
    [{ ...user, client_secret: 12345678901, refresh_token: ['test-value-0000-first', 'test-value-0000/second'] }, ''],
    [{ type: 'authorized_user', client_id: 'fixture-id', client_secret: 12345678901, refresh_token: 98765432109876 }, ''],
    [{ ...external, credential_source: { url: 'http://127.0.0.1:1/subject', headers: { 'X-Api-Key': 1234567890123 } } }, ''],
  ];
  const wire = (form: string | undefined) => (form ?? '').split('&').map((part) => part.split('=') as [string, string]);
  try {
    for (const [account, contents] of rows) {
      writeFileSync(adc, JSON.stringify(account));
      writeFileSync(subject, contents);
      const requests = await oracle.googleTokenRequests(account);
      const sent = requests.flatMap(({ form }) => wire(form).filter(([name]) => ['subject_token', 'refresh_token', 'client_secret'].includes(name)));
      const basic = requests.flatMap(({ authorization }) => authorization?.startsWith('Basic ') ? [authorization.slice('Basic '.length)] : []);
      const apiKeys = requests.flatMap(({ headers }) => headers['x-api-key'] ?? []);
      assert.ok(sent.length > 0, JSON.stringify(account));
      const { observations } = await openCodeGoogleCredentials({ cwd, env: { GOOGLE_APPLICATION_CREDENTIALS: adc } }, false);
      const protectedTexts = new Set(observations.flatMap(({ value, spellings }) => typeof value === 'string'
        ? [value, ...spellings?.map(({ text }) => text) ?? []] : []));
      for (const [name, value] of [...sent.filter(([name, value]) => name !== 'subject_token' || !value.includes('url-subject')),
        ...apiKeys.map((value) => ['x-api-key', value] as const)]) {
        assert.ok(protectedTexts.has(value), `${name} as sent: ${value}`);
        assert.ok(protectedTexts.has(new URLSearchParams(`v=${value}`).get('v')!), `${name} as decoded`);
      }
      if (basic.length > 0) assert.ok(protectedTexts.has(String(account.client_secret)), 'the converted secret inside the Basic pair');
      assert.deepEqual(observations.flatMap((observation) => observation.source === 'googleBasic' ? [observation.value] : []).sort(), basic.sort());
    }
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
