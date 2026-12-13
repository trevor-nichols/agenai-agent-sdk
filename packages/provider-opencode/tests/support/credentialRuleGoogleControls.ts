import { credentialCaseTest } from './credentialCaseLog.js';
import type { Document, Fixture, verify } from './credentialRulePublication.js';

const test = credentialCaseTest('G-O1');

export function registerGoogleCredentialControls(run: typeof verify, echo: (value: string) => string) {
  const fileToken = 'test-value-0000-file';
  const refresh = 'test-value-0000-refresh';
  const secret = 'test-value-0000-secret';
  const privateKey = 'test-value-0000-private-key';
  const urlToken = 'test-value-0000-url';
  const sourceHeader = 'test-value-0000-header';
  const oauth = { client_id: 'fixture-client', client_secret: secret, refresh_token: refresh };
  const external = { type: 'external_account', audience: '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/q',
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt' };
  const file = { file: 'subject.txt' };
  const url = { url: 'http://127.0.0.1:1/token?key=' + urlToken, headers: { 'X-Api-Key': sourceHeader } };
  const impersonation = { type: 'impersonated_service_account',
    service_account_impersonation_url: 'http://127.0.0.1:1/serviceAccounts/fixture:generateAccessToken' };
  const googleCases: readonly [string, Document, readonly string[]][] = [
    ['authorized user ignores source fields', { ...oauth, type: 'authorized_user', private_key: privateKey, credential_source: file }, [secret, refresh]],
    ['authorized user validates its client id', { ...oauth, client_id: '', type: 'authorized_user', credential_source: file }, []],
    ['JWT fallback reads only the key', { ...oauth, type: 'future_jwt', client_email: 'fixture@example.invalid', private_key: privateKey,
      credential_source: file }, [privateKey]],
    ['JWT requires an email', { type: 'service_account', private_key: privateKey, credential_source: file }, []],
    ['external authorized user ignores the subject source', { ...oauth, type: 'external_account_authorized_user', credential_source: file },
      [secret, refresh]],
    ['identity pool rejects simultaneous file and URL', { ...external, client_id: oauth.client_id, client_secret: secret,
      credential_source: { ...file, ...url } }, []],
    ['identity pool rejects simultaneous file and certificate', { ...external,
      credential_source: { ...file, certificate: { use_default_certificate_config: true } } }, []],
    ['identity pool rejects a programmatic supplier alongside a source', { ...external, credential_source: file, subject_token_supplier: {} }, []],
    ['45 B identity pool rejects its transporter before reading a file', { ...external, transporter: {}, credential_source: file }, []],
    ['45 B external authorized user rejects its transporter', { ...oauth, type: 'external_account_authorized_user', transporter: {} }, []],
    ['45 B outer impersonation rejects its transporter before using the nested account',
      { ...impersonation, transporter: {}, source_credentials: { type: 'authorized_user', ...oauth } }, []],
    ['identity pool rejects a missing audience first', { ...external, audience: undefined, credential_source: file }, []],
    ['file supplier ignores headers and nested accounts', { ...external, credential_source: { ...file, headers: url.headers },
      source_credentials: { type: 'authorized_user', ...oauth } }, [fileToken]],
    ['URL supplier uses its own headers and query', { ...external, credential_source: url }, [sourceHeader, urlToken]],
    ['AWS supplier ignores an unrelated file and headers', { ...external, credential_source: { ...file, ...url, environment_id: 'aws1',
      regional_cred_verification_url: 'http://127.0.0.1:1/verify' } }, [urlToken]],
    ['impersonation reaches a valid nested source', { ...impersonation, source_credentials: { ...external, credential_source: file } }, [fileToken]],
    ['impersonation rejects an invalid target', { ...impersonation, service_account_impersonation_url: 'http://127.0.0.1:1/invalid',
      source_credentials: { ...external, credential_source: file } }, []],
  ];
  for (const [name, account, expected] of googleCases) {
    test(`consumer parity / Google ADC dispatch / ${name}`, async () => {
      const probes = [fileToken, refresh, secret, privateKey, urlToken, sourceHeader];
      await run({ effective: {}, files: { 'proj/identity.json': JSON.stringify(account), 'proj/subject.txt': fileToken },
        env: { GOOGLE_APPLICATION_CREDENTIALS: 'identity.json' } }, probes.map(echo), expected.map((text) => ({ text })));
    });
  }

  for (const [name, command, allowed, type, fresh, expected] of [
    ['OIDC', 'fixture-command', '1', 'id_token', true, 'idToken'],
    ['SAML', 'fixture-command', '1', 'saml2', true, 'samlToken'],
    ['expired response', 'fixture-command', '1', 'id_token', false, undefined],
    ['disabled executable', 'fixture-command', '0', 'id_token', true, undefined],
    ['missing command', '', '1', 'id_token', true, undefined],
    ['45 B unsplittable command', ' \t ', '1', 'id_token', true, undefined],
  ] as const) {
    test(`consumer parity / Google executable cache / ${name}`, async () => {
      const idToken = 'test-value-0000-id-token';
      const samlToken = 'test-value-0000-saml-response';
      const expiry = Math.floor(Date.now() / 1_000) + (fresh ? 3_600 : -3_600);
      const files = {
        'proj/identity.json': JSON.stringify({ ...external, credential_source: { ...file, executable: { command, output_file: 'cached.json' } } }),
        'proj/subject.txt': fileToken,
        'proj/cached.json': JSON.stringify({ version: 1, success: true, expiration_time: expiry,
          token_type: 'urn:ietf:params:oauth:token-type:' + type, id_token: idToken, saml_response: samlToken }),
      };
      await run({ effective: {}, files, env: { GOOGLE_APPLICATION_CREDENTIALS: 'identity.json', GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: allowed } },
        [echo(fileToken), echo(idToken), echo(samlToken)], expected ? [{ text: { idToken, samlToken }[expected] }] : []);
    });
  }
  for (const certificate of [undefined, 'test-value-0000-malformed-certificate']) {
    test(`review 45 B / Google certificate is ${certificate ? 'malformed' : 'missing'} before key open`, async () => {
      const account = { ...external, credential_source: { certificate: { certificate_config_location: 'cert-config.json' } } };
      const files = {
        'proj/identity.json': JSON.stringify(account),
        'proj/cert-config.json': JSON.stringify({ cert_configs: { workload: { cert_path: 'certificate', key_path: 'key' } } }),
        'proj/key': fileToken,
        ...certificate ? { 'proj/certificate': certificate } : {},
      };
      await run({ effective: {}, files, env: { GOOGLE_APPLICATION_CREDENTIALS: 'identity.json' } }, [echo(fileToken)], []);
    });
  }

  test('review 45 B / rejected Google documents never lend spellings to accepted ones', async () => {
    const value = 'test-value-0000/ordinary';
    const syntaxSpelling = String.raw`test-value-0000\u002fordinary`;
    const constructorSpelling = String.raw`test-value-0000\/ordinary`;
    const accepted = { ...oauth, type: 'authorized_user', refresh_token: value };
    const files = {
      'proj/broken.json': `{"refresh_token":"${syntaxSpelling}"} trailing prose`,
      'alt/application_default_credentials.json': JSON.stringify({ ...accepted, type: 'external_account_authorized_user',
        transporter: {}, refresh_token: constructorSpelling }).replace(JSON.stringify(constructorSpelling), `"${constructorSpelling}"`),
      'home/.config/gcloud/application_default_credentials.json': JSON.stringify(accepted),
    };
    await run({ effective: {}, files, env: { GOOGLE_APPLICATION_CREDENTIALS: 'broken.json', CLOUDSDK_CONFIG: '~/../alt' } },
      [value, syntaxSpelling, constructorSpelling].map(echo), [{ text: value }]);
  });

  for (const type of ['authorized_user', 'external_account_authorized_user']) {
    test(`review 45 B / Google ${type} encodes the exact padded refresh value`, async () => {
      const body = 'test-value-0000/!~+🧪';
      const exact = ` ${body} `;
      const wire = '+test-value-0000%2F%21%7E%2B%F0%9F%A7%AA+';
      const files = { 'proj/identity.json': JSON.stringify({ ...oauth, type, refresh_token: exact }) };
      await run({ effective: {}, files, env: { GOOGLE_APPLICATION_CREDENTIALS: 'identity.json' } },
        [echo(exact), echo(body), 'refresh_token=' + wire, 'Ordinary example=' + wire.slice(1, -1)],
        [{ text: exact }, { text: body, wholeOnly: true }, { text: wire }]);
    });
  }

  test('round 52 / Google STS sends a subject token file in its exact form spelling', async () => {
    const body = 'test-value-0000/!~+🧪';
    const exact = ` ${body}\n`;
    const wire = '+test-value-0000%2F%21%7E%2B%F0%9F%A7%AA%0A';
    const files = { 'proj/identity.json': JSON.stringify({ ...external, credential_source: file }), 'proj/subject.txt': exact };
    await run({ effective: {}, files, env: { GOOGLE_APPLICATION_CREDENTIALS: 'identity.json' } },
      [echo(exact), 'subject_token=' + wire, 'Ordinary example=' + wire.slice(1, -3)],
      [{ text: exact }, { text: body, wholeOnly: true }, { text: ` ${body}`, wholeOnly: true }, { text: wire }]);
  });

  test('round 52 / Google sends a numeric JSON subject token as its digits', async () => {
    const files = { 'proj/identity.json': JSON.stringify({ ...external, credential_source: { ...file,
      format: { type: 'json', subject_token_field_name: 'token' } } }), 'proj/subject.txt': '{"token":1234567890123}' };
    await run({ effective: {}, files, env: { GOOGLE_APPLICATION_CREDENTIALS: 'identity.json' } }, [echo('1234567890123')],
      [{ text: '1234567890123' }]);
  });

  test('round 52 / Google sends numeric and array credential fields and headers as JavaScript strings', async () => {
    const joined = ['test-value-0000-first', 'test-value-0000/second'];
    const files = {
      'proj/identity.json': JSON.stringify({ type: 'authorized_user', client_id: 'fixture-client', client_secret: 12345678901,
        refresh_token: 98765432109876 }),
      'alt/application_default_credentials.json': JSON.stringify({ ...external, credential_source: { url: 'http://127.0.0.1:1/subject',
        headers: { 'X-Api-Key': 1234567890123 } } }),
      'home/.config/gcloud/application_default_credentials.json': JSON.stringify({ type: 'external_account_authorized_user',
        client_secret: secret, refresh_token: joined, token_url: 'http://127.0.0.1:1/token' }),
    };
    const form = 'test-value-0000-first%2Ctest-value-0000%2Fsecond';
    await run({ effective: {}, files, env: { GOOGLE_APPLICATION_CREDENTIALS: 'identity.json', CLOUDSDK_CONFIG: '~/../alt' } },
      ['98765432109876', '12345678901', '1234567890123', String(joined), 'refresh_token=' + form].map(echo),
      [{ text: '98765432109876' }, { text: '12345678901' }, { text: '1234567890123' }, { text: String(joined) }, { text: form }]);
  });

  test('round 52 / an external authorized user without a client ID sends `undefined` in its Basic pair', async () => {
    const basic = Buffer.from(`undefined:${secret}`).toString('base64');
    const files = { 'proj/identity.json': JSON.stringify({ type: 'external_account_authorized_user', client_secret: secret,
      refresh_token: refresh, token_url: 'http://127.0.0.1:1/token' }) };
    await run({ effective: {}, files, env: { GOOGLE_APPLICATION_CREDENTIALS: 'identity.json' } }, [basic, secret, refresh].map(echo),
      [{ text: basic }, { text: secret }, { text: refresh }]);
  });
}

export function googleSubject(value: string, format?: Readonly<Record<string, string>>): Fixture {
  return { effective: {}, files: { 'proj/subject.txt': value, 'proj/identity.json': JSON.stringify({
    type: 'external_account', audience: 'fixture-audience', credential_source: { file: 'subject.txt', format },
  }) }, env: { GOOGLE_APPLICATION_CREDENTIALS: 'identity.json' } };
}
