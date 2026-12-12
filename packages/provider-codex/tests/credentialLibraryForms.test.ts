// ------------------------------------------------------------------------------------------------
//                credentialLibraryForms.test.ts - Credentials in the form each library reads them: key sections, fallbacks, bytes and links - Dependencies: ambientCredentials, credentials, googleCredentials
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { createECDH, createPrivateKey } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { readCodexAmbientCredentials, readCodexStoreCredentials } from '../src/node/ambientCredentials.js';
import { createCodexCredentialSet } from '../src/node/credentials.js';
import { readCodexGoogleCredentials } from '../src/node/googleCredentials.js';
import { replay } from './support/credentialDifferential.js';
import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { configRead, messageTurn, playTurns, streams } from './support/displayScriptedTurns.js';

const KEY = '-----BEGIN PRIVATE KEY-----\ntest-value-0000-section-private-key\n-----END PRIVATE KEY-----';
const CERTIFICATE = '-----BEGIN CERTIFICATE-----\ntest-value-0000-section-certificate\n-----END CERTIFICATE-----';
const signal = () => AbortSignal.timeout(10_000);

/** A throwaway HOME holding `files` (bytes as given, a name ending in `/` a directory), and the provider's read there. */
async function home(t: TestContext, files: Readonly<Record<string, string | Uint8Array | object>>, env: Readonly<Record<string, string>> = {}, config: Record<string, unknown> = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-library-forms-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const fill = (value: string) => value.replaceAll('{{HOME}}', base);
  for (const [path, content] of Object.entries(files)) {
    if (path.endsWith('/')) { await mkdir(join(base, path), { recursive: true }); continue; }
    await mkdir(dirname(join(base, path)), { recursive: true });
    await writeFile(join(base, path), content instanceof Uint8Array ? content : fill(typeof content === 'string' ? content : JSON.stringify(content)));
  }
  await mkdir(join(base, '.codex'), { recursive: true });
  const scope = { codexHome: join(base, '.codex'), env: { HOME: base, CODEX_HOME: join(base, '.codex'), ...Object.fromEntries(Object.entries(env).map(([name, value]) => [name, fill(value)])) } };
  return { base, scope, read: () => readCodexAmbientCredentials(scope, JSON.parse(fill(JSON.stringify(config))) as Record<string, unknown>, undefined, signal()) };
}
const workload = (path: string) => ({ cert_configs: { workload: { cert_path: path, key_path: path } } });

// ------------------------------------------------------------------------------------------------
//                A Key File Holding More Than the Key
// ------------------------------------------------------------------------------------------------

for (const [name, text] of [
  ['a certificate then the key', `${CERTIFICATE}\n${KEY}\n`],
  ['a PKCS#12 export\'s bag attributes before the key', `Bag Attributes\n    localKeyID: 01 00 00 00\nKey Attributes: <No Attributes>\n${KEY}\n`],
] as const) {
  test(`a certificate config's key file holding ${name} teaches the key section google-auth sends`, async (t) => {
    const { read } = await home(t, { 'combined.pem': text, 'public.pem': CERTIFICATE,
      'certificate.json': { cert_configs: { workload: { cert_path: '{{HOME}}/public.pem', key_path: '{{HOME}}/combined.pem' } } } }, { GOOGLE_API_CERTIFICATE_CONFIG: '{{HOME}}/certificate.json' });

    assert.equal((await read()).values.map(({ text }) => text).includes(KEY + '\n'), true);
  });
}

test("an OTLP exporter's combined key file teaches the key section its TLS identity reads", async (t) => {
  const { read } = await home(t, { 'otel.pem': `${CERTIFICATE}\n${KEY}\n` }, {}, { otel: { exporter: { 'otlp-grpc': { endpoint: 'https://census.example.com', tls: { 'client-certificate': '{{HOME}}/otel.pem', 'client-private-key': '{{HOME}}/otel.pem' } } } } });

  assert.equal((await read()).values.map(({ text }) => text).includes(KEY), true);
});

test("the GKE workload bundle, which holds the chain beside the key, teaches the key section", async (t) => {
  const { base, scope } = await home(t, { 'bundle.pem': `${CERTIFICATE}\n${CERTIFICATE}\n${KEY}\n` });
  const { values } = await readCodexGoogleCredentials(scope.env, [], undefined, signal(), { runsGcloud: false, gkeBundle: join(base, 'bundle.pem') });

  assert.equal(values.map(({ text }) => text).includes(KEY + '\n'), true);
});

/** A certificate as long as a real one, which is longer than the key beside it. */
const LEAF = `-----BEGIN CERTIFICATE-----\n${'test-value-0000-public-certificate-'.repeat(4)}\n-----END CERTIFICATE-----`;
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----\n${'test-value-0000-public-key-'.repeat(2)}\n-----END PUBLIC KEY-----`;
/** What each reader learns from a file holding `printed` and then `KEY`, in the set the provider redacts with. */
const learnedFrom = async (t: TestContext, printed: string) => {
  const file = `${printed}\n${KEY}\n`;
  const google = await home(t, { 'combined.pem': file, 'certificate.json': workload('{{HOME}}/combined.pem') }, { GOOGLE_API_CERTIFICATE_CONFIG: '{{HOME}}/certificate.json' });
  const otel = await home(t, { 'otel.pem': file }, {}, { otel: { exporter: { 'otlp-http': { endpoint: 'https://census.example.com', tls: { 'client-certificate': '{{HOME}}/otel.pem', 'client-private-key': '{{HOME}}/otel.pem' } } } } });
  const bundle = await home(t, { 'bundle.pem': file });
  return [
    (await google.read()).values, (await otel.read()).values,
    (await readCodexGoogleCredentials(bundle.scope.env, [], undefined, signal(), { runsGcloud: false, gkeBundle: join(bundle.base, 'bundle.pem') })).values,
  ].map((values) => {
    const credentials = createCodexCredentialSet();
    credentials.learnStored(values);
    return credentials;
  });
};

for (const [name, printed] of [
  ['a certificate config\'s key file holding the certificate and a public key', `${LEAF}\n${PUBLIC_KEY}`],
  ['a key file holding the chain', `${LEAF}\n${LEAF}`],
] as const) {
  test(`${name}: what precedes the key, printed alone, stays visible, and the key is replaced (Google key_path, OTLP and the GKE bundle)`, async (t) => {
    const credentials = await learnedFrom(t, printed);

    assert.deepEqual(credentials.map((set) => [set.replace(printed), set.replace(KEY)]), Array(3).fill([printed, '[REDACTED]']));
  });
}

/** An EC key made at run time from an obviously fake scalar, so its PKCS#8 and SEC1 forms are real conversions. */
function fakeEcKey() {
  const scalar = Buffer.from('test-value-0000-ec-private-key-0');
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(scalar);
  const point = ecdh.getPublicKey();
  const key = createPrivateKey({ format: 'jwk', key: {
    kty: 'EC', crv: 'P-256', d: scalar.toString('base64url'), x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'),
  } });
  return { sec1: String(key.export({ format: 'pem', type: 'sec1' })).trim(), pkcs8: String(key.export({ format: 'pem', type: 'pkcs8' })).trim() };
}

test('a private-key block is also learned in the forms a tool converting it prints: PKCS#8 of a SEC1 key, and SEC1 of a PKCS#8 one', async (t) => {
  const { sec1, pkcs8 } = fakeEcKey();
  const google = await home(t, { 'client.pem': `${CERTIFICATE}\n${sec1}\n`, 'certificate.json': workload('{{HOME}}/client.pem') }, { GOOGLE_API_CERTIFICATE_CONFIG: '{{HOME}}/certificate.json' });
  const otel = await home(t, { 'otel.pem': `${CERTIFICATE}\n${pkcs8}\n` }, {}, { otel: { exporter: { 'otlp-grpc': { endpoint: 'https://census.example.com', tls: { 'client-certificate': '{{HOME}}/otel.pem', 'client-private-key': '{{HOME}}/otel.pem' } } } } });
  const [fromSec1, fromPkcs8] = [(await google.read()).values, (await otel.read()).values].map((values) => {
    const credentials = createCodexCredentialSet();
    credentials.learnStored(values);
    return credentials;
  });

  assert.deepEqual([fromSec1!.replace(`openssl printed ${pkcs8}`), fromPkcs8!.replace(`openssl printed ${sec1}`)], ['openssl printed [REDACTED]', 'openssl printed [REDACTED]']);
  const probes = [sec1, pkcs8, CERTIFICATE].map((text) => '<' + text + '>');
  assert.deepEqual(await publishedMessageBatch({}, google.scope.env, probes), ['<[REDACTED]>', '<[REDACTED]>', probes[2]]);
  const config = { otel: { exporter: { 'otlp-grpc': { endpoint: 'https://census.example.com', tls: { 'client-private-key': join(otel.base, 'otel.pem') } } } } };
  assert.deepEqual(await publishedMessageBatch(config, otel.scope.env, probes), ['<[REDACTED]>', '<[REDACTED]>', probes[2]]);
});

test("a named certificate config without a workload entry falls back to gcloud's, as google-auth does", async (t) => {
  const { read } = await home(t, {
    'ecp.json': { cert_configs: { ecp: { libs: { ecp: '/census/ecp' } } } },
    '.config/gcloud/certificate_config.json': workload('{{HOME}}/client.key'), 'client.key': `${CERTIFICATE}\n${KEY}\n`,
  }, { GOOGLE_API_CERTIFICATE_CONFIG: '{{HOME}}/ecp.json' });

  assert.equal((await read()).values.map(({ text }) => text).includes(KEY + '\n'), true);
});

test('an impersonated chain deeper than the provider follows leaves the Google files unread', async (t) => {
  let account: Record<string, unknown> = { type: 'authorized_user', client_id: 'census', client_secret: 'test-value-0000-deep-secret', refresh_token: 'test-value-0000-deep-refresh' };
  for (let level = 0; level < 9; level++) account = { type: 'impersonated_service_account', service_account_impersonation_url: 'https://census.example.com/x:generateAccessToken', source_credentials: account };
  const { read } = await home(t, { 'gcp.json': account }, { GOOGLE_APPLICATION_CREDENTIALS: '{{HOME}}/gcp.json' });

  assert.equal((await read()).untraced.includes('model_providers.*.credential_file (unread)'), true);
});

// ------------------------------------------------------------------------------------------------
//                Bytes, Escapes and Links as Codex Reads Them
// ------------------------------------------------------------------------------------------------

test('a .env line that is not UTF-8 is skipped alone, and the entries after it are read, as dotenvy reads them', async (t) => {
  const bytes = Buffer.concat([Buffer.from('NOTE="caf'), Buffer.from([0xe9]), Buffer.from('\nAWS_SECRET_ACCESS_KEY=test-value-0000-dotenv-secret\n')]);
  const { read } = await home(t, { '.codex/.env': bytes });
  const { environment } = await read();

  assert.deepEqual(environment, { AWS_SECRET_ACCESS_KEY: 'test-value-0000-dotenv-secret' });
});

test('a .env line that is not UTF-8 inside a quoted value drops the value in progress, and the next entry is read', async (t) => {
  const bytes = Buffer.concat([Buffer.from('NOTE="first line\ncaf'), Buffer.from([0xe9]), Buffer.from(' second"\nAWS_SECRET_ACCESS_KEY=test-value-0000-dotenv-after\n')]);
  const { read } = await home(t, { '.codex/.env': bytes });
  const { environment } = await read();

  assert.deepEqual(environment, { AWS_SECRET_ACCESS_KEY: 'test-value-0000-dotenv-after' });
});

test('a URL password with a bare % is learned as written, which is what the HTTP client sends', async (t) => {
  const credentials = createCodexCredentialSet({ env: { HTTPS_PROXY: 'http://census:p%zz-test-value-0000@127.0.0.1:9' } });
  const { read } = await home(t, { '.codex/environments.toml': '[[environments]]\nid = "census"\nurl = "wss://census:q%zz-test-value-0000@census.example.com/exec"\n' });

  credentials.learnStored((await read()).configured, undefined, [], 'configured');
  assert.equal(credentials.replace('Show p%zz-test-value-0000 and q%zz-test-value-0000.'), 'Show [REDACTED] and [REDACTED].');
});

test('a symlinked agent role file or folder is found, as Codex follows the link', async (t) => {
  const file = await home(t, { 'roles/helper.toml': 'description = "Helper"\n' });
  await mkdir(join(file.base, '.codex', 'agents'), { recursive: true });
  await symlink(join(file.base, 'roles', 'helper.toml'), join(file.base, '.codex', 'agents', 'helper.toml'));
  const folder = await home(t, { 'roles/helper.toml': 'description = "Helper"\n' });
  await mkdir(join(folder.base, '.codex', 'agents'), { recursive: true });
  await symlink(join(folder.base, 'roles'), join(folder.base, '.codex', 'agents', 'linked'));

  assert.deepEqual([(await file.read()).untraced.includes('agents/*.toml'), (await folder.read()).untraced.includes('agents/*.toml')], [true, true]);
});

test('an OTLP header list from the environment fails closed: every value is a secret but under a category name', () => {
  const credentials = createCodexCredentialSet({ env: {
    OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer%20test-value-0000-otlp-bearer-token,x-api-key=test-value-0000-otlp-key,accept=application/json-test-value-0000',
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-scope-orgid=test-value-0000-otlp-tenant,x-region=test-value-0000-otlp-region',
  } });

  assert.deepEqual(['test-value-0000-otlp-bearer-token', 'test-value-0000-otlp-key', 'application/json-test-value-0000', 'test-value-0000-otlp-tenant', 'test-value-0000-otlp-region']
    .map((value) => credentials.exposes(`before ${value} after`)), [true, true, false, false, false]);
});

test("an OTLP header from the environment whose name has no credential term, such as Honeycomb's x-honeycomb-team key, is a secret", () => {
  const credentials = createCodexCredentialSet({ env: { OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'x-honeycomb-team=test-value-0000-honeycomb-key' } });

  assert.equal(credentials.replace('Exporter key test-value-0000-honeycomb-key in the log.'), 'Exporter key [REDACTED] in the log.');
});

test('environments.toml is read again before each turn, a short bearer token at any length', async (t) => {
  const { base, read } = await home(t, { '.codex/environments.toml': '[[environments]]\nid = "census"\nurl="wss://127.0.0.1:9"\nauth_bearer_token = "q7Zp9x"\n' });
  const store = (await read()).stores.find((entry) => entry.kind === 'environments');
  assert.ok(store, 'environments.toml is among the stores read again before each turn');
  await writeFile(join(base, '.codex', 'environments.toml'), '[[environments]]\nid = "census"\nurl="wss://127.0.0.1:9"\nauth_bearer_token = "r8Yq0w"\n');

  const updated = await readCodexStoreCredentials(store, signal());
  assert.deepEqual({ ...updated, documented: updated.documented.map(({ text }) => text) },
    { values: [], configured: [], documented: ['r8Yq0w'], schemes: [] });
});

test("a short bearer token written to environments.toml between turns is replaced in the next turn's text", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-library-forms-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const environments = (token: string) => writeFile(join(base, '.codex', 'environments.toml'), `[[environments]]\nid = "census"\nurl="wss://127.0.0.1:9"\nauth_bearer_token = "${token}"\n`);
  await mkdir(join(base, '.codex'), { recursive: true });
  await environments('q7Zp9x');
  const run = await replay({
    withoutCredentials: true, env: { HOME: base, CODEX_HOME: join(base, '.codex') }, policy: true, answers: { 'config/read': configRead(() => ({})) },
    turnsByPrompt: { first: messageTurn(['First.']), second: messageTurn(['Remote token r8Yq0w here.']) },
  }, async (codex) => (await playTurns(codex, ['first', 'second'], () => environments('r8Yq0w'))).flat());

  assert.equal(Object.values(streams(run.published)).join('').includes('r8Yq0w'), false);
});

test('a declared value is protected whole, each private-key block in it alone, and each block in every form a tool converting it prints', () => {
  const { sec1, pkcs8 } = fakeEcKey();
  const declared = `${CERTIFICATE}\n${sec1}\n${KEY}\n`;
  const credentials = createCodexCredentialSet({ extraSecretValues: [declared] });

  assert.deepEqual([declared, sec1, pkcs8, KEY].map((text) => credentials.replace(`openssl printed ${text}`)), Array(4).fill('openssl printed [REDACTED]'));
  assert.equal(credentials.replace(`the chain ${CERTIFICATE}`), `the chain ${CERTIFICATE}`);
});
