// ------------------------------------------------------------------------------------------------
//                credentialPartialStores.test.ts - Stores read entry by entry, the files google-auth and Codex fall back to, and paths as Codex resolves them - Dependencies: ambientCredentials, googleCredentials
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { CodexPartialStoreRead, readCodexAmbientCredentials, readCodexCredentialStore } from '../src/node/ambientCredentials.js';
import { readCodexGoogleCredentials } from '../src/node/googleCredentials.js';

const KEY = (name: string) => `-----BEGIN PRIVATE KEY-----test-value-0000-${name}-----END PRIVATE KEY-----`;
const signal = () => AbortSignal.timeout(10_000);

/** A throwaway HOME holding `files` (a name ending in `/` is a directory), a working directory inside it, and the provider's read. */
async function home(t: TestContext, files: Readonly<Record<string, unknown>>, env: Readonly<Record<string, string>> = {}, config: Record<string, unknown> = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-partial-stores-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const fill = (value: string) => value.replaceAll('{{HOME}}', base);
  for (const [path, content] of Object.entries(files)) {
    if (path.endsWith('/')) await mkdir(join(base, path), { recursive: true });
    else await mkdir(dirname(join(base, path)), { recursive: true }).then(() => writeFile(join(base, path), fill(typeof content === 'string' ? content : JSON.stringify(content))));
  }
  await mkdir(join(base, '.codex'), { recursive: true });
  await mkdir(join(base, 'work'), { recursive: true });
  const filled = { HOME: base, CODEX_HOME: join(base, '.codex'), ...Object.fromEntries(Object.entries(env).map(([name, value]) => [name, fill(value)])) };
  const scope = { codexHome: join(base, '.codex'), env: filled, cwd: join(base, 'work') };
  return { base, env: filled, read: () => readCodexAmbientCredentials(scope, JSON.parse(fill(JSON.stringify(config))) as Record<string, unknown>, undefined, signal()) };
}
const DEFAULT_KEYS = '[default]\naws_access_key_id = test-value-0000-default-key-id\naws_secret_access_key = test-value-0000-default-secret\n';
const external = (source: Record<string, unknown>) => ({ type: 'external_account', audience: '//iam.googleapis.com/census', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', token_url: 'https://census.example.com/token', credential_source: source });

// ------------------------------------------------------------------------------------------------
//                AWS: One Unreadable File Leaves the Rest
// ------------------------------------------------------------------------------------------------

for (const [name, files, env] of [
  ['an unused profile whose web_identity_token_file is a directory', { '.aws/credentials': DEFAULT_KEYS, '.aws/config': '[profile unused]\nrole_arn = arn:aws:iam::000000000000:role/unused\nweb_identity_token_file = {{HOME}}/token-dir\n', 'token-dir/': '' }, {}],
  ['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE naming a directory', { '.aws/credentials': DEFAULT_KEYS, 'token-dir/': '' }, { AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: '{{HOME}}/token-dir' }],
  ['~/.aws/config itself a directory', { '.aws/credentials': DEFAULT_KEYS, '.aws/config/': '' }, {}],
] as const) {
  test(`with ${name}, every other AWS entry is learned and the chain is reported unread`, async (t) => {
    const { read } = await home(t, files, env);
    const { values, untraced } = await read();

    assert.deepEqual([values.map(({ text }) => text).includes('test-value-0000-default-secret'), values.map(({ text }) => text).includes('test-value-0000-default-key-id'), untraced.includes('model_providers.*.aws (unread)')], [true, false, true]);
  });
}

test('a store read again that leaves a file unread still gives what it read, and says so', async (t) => {
  const { read } = await home(t, { '.aws/credentials': DEFAULT_KEYS, 'token-dir/': '' }, { AWS_WEB_IDENTITY_TOKEN_FILE: '{{HOME}}/token-dir' });
  const aws = (await read()).stores.find((store) => store.kind === 'aws')!;
  const failure = await readCodexCredentialStore(aws, signal()).then(() => undefined, (error: unknown) => error);

  assert.ok(failure instanceof CodexPartialStoreRead);
  assert.equal(failure.values.map(({ text }) => text).includes('test-value-0000-default-secret'), true);
});

// ------------------------------------------------------------------------------------------------
//                Google: The Library's Fallbacks
// ------------------------------------------------------------------------------------------------

test("a JSON-format subject token file teaches the field google-auth sends", async (t) => {
  const { read } = await home(t, {
    'gcp.json': external({ file: '{{HOME}}/subject.json', format: { type: 'json', subject_token_field_name: 'access_token' } }),
    'subject.json': { access_token: 'test-value-0000-json-subject-token', issued: 'test-value-0000-json-issued' },
  }, { GOOGLE_APPLICATION_CREDENTIALS: '{{HOME}}/gcp.json' });
  const { values } = await read();

  assert.deepEqual([values.map(({ text }) => text).includes('test-value-0000-json-subject-token'), values.map(({ text }) => text).includes('test-value-0000-json-issued')], [true, false]);
});

test('CLOUDSDK_CONTEXT_AWARE_CERTIFICATE_CONFIG_FILE_PATH names the certificate config after GOOGLE_API_CERTIFICATE_CONFIG', async (t) => {
  const config = (key: string) => ({ cert_configs: { workload: { cert_path: '{{HOME}}/client.pem', key_path: `{{HOME}}/${key}.key` } } });
  const files = {
    'context.json': config('context'), 'api.json': config('api'), 'context.key': KEY('context-key'), 'api.key': KEY('api-key'),
    'client.pem': '-----BEGIN CERTIFICATE-----test-value-0000-public-----END CERTIFICATE-----',
  };
  const alone = await (await home(t, files, { CLOUDSDK_CONTEXT_AWARE_CERTIFICATE_CONFIG_FILE_PATH: '{{HOME}}/context.json' })).read();
  const both = await (await home(t, files, { GOOGLE_API_CERTIFICATE_CONFIG: '{{HOME}}/api.json', CLOUDSDK_CONTEXT_AWARE_CERTIFICATE_CONFIG_FILE_PATH: '{{HOME}}/context.json' })).read();

  assert.deepEqual([alone.values.map(({ text }) => text).includes(KEY('context-key')), both.values.map(({ text }) => text).includes(KEY('api-key')), both.values.map(({ text }) => text).includes(KEY('context-key'))], [true, true, false]);
});

test("with no certificate config, the GKE workload credential bundle's private-key block is learned", async (t) => {
  const { base, env } = await home(t, { 'bundle.pem': `${KEY('gke-bundle')}\n-----BEGIN CERTIFICATE-----test-value-0000-gke-chain-----END CERTIFICATE-----\n` });
  const bundle = { runsGcloud: false, gkeBundle: join(base, 'bundle.pem') };
  const without = await readCodexGoogleCredentials(env, [], undefined, signal(), bundle);
  await mkdir(join(base, '.config', 'gcloud'), { recursive: true });
  await writeFile(join(base, '.config', 'gcloud', 'certificate_config.json'), JSON.stringify({ cert_configs: { workload: { cert_path: join(base, 'absent.pem'), key_path: join(base, 'absent.key') } } }));
  const withConfig = await readCodexGoogleCredentials(env, [], undefined, signal(), bundle);

  assert.deepEqual([without.values.some((value) => value.text.includes('test-value-0000-gke-bundle')), withConfig.values.some((value) => value.text.includes('test-value-0000-gke-bundle'))], [true, false]);
});

test("a SecureConnect certificate command, which only gcloud runs, is reported untraced", async (t) => {
  const { read } = await home(t, { '.secureConnect/context_aware_metadata.json': { cert_provider_command: ['/census/bin/endpoint-verification', '--print_certificate'] } });

  assert.equal((await read()).untraced.includes('Google SecureConnect certificate command'), true);
});

test("the gcloud on PATH has its installation's properties read when a provider runs gcloud, and only then", async (t) => {
  const files = { 'sdk/bin/gcloud': '#!/bin/sh\nexit 1\n', 'sdk/properties': '[proxy]\nusername = test-value-0000-install-user\npassword = test-value-0000-install-password\n' };
  const vertex = { model_providers: { vertex: { name: 'Vertex', base_url: 'https://census.example.com/v1', project_id: 'census', location: 'us-central1' } } };
  const runs = await (await home(t, files, { PATH: '{{HOME}}/sdk/bin' }, vertex)).read();
  const idle = await (await home(t, files, { PATH: '{{HOME}}/sdk/bin' })).read();

  assert.deepEqual([runs.values.map(({ text }) => text).includes('test-value-0000-install-password'), runs.values.map(({ text }) => text).includes('test-value-0000-install-user'), idle.values.map(({ text }) => text).includes('test-value-0000-install-password')], [true, false, false]);
});

// ------------------------------------------------------------------------------------------------
//                Paths as Codex Resolves Them, and Codex's Own Files
// ------------------------------------------------------------------------------------------------

test('a relative store path resolves in the working directory Codex runs in', async (t) => {
  const { read } = await home(t, {
    'work/adc.json': { type: 'authorized_user', client_id: 'test-value-0000-relative-client', client_secret: 'test-value-0000-relative-secret', refresh_token: 'test-value-0000-relative-refresh' },
    'work/aws/credentials': '[default]\naws_secret_access_key = test-value-0000-relative-aws-secret\n',
  }, { GOOGLE_APPLICATION_CREDENTIALS: 'adc.json', AWS_SHARED_CREDENTIALS_FILE: 'aws/credentials' });
  const { values } = await read();

  assert.deepEqual([values.map(({ text }) => text).includes('test-value-0000-relative-refresh'), values.map(({ text }) => text).includes('test-value-0000-relative-aws-secret')], [true, true]);
});

test("each OTLP exporter's TLS client key is learned by its private-key block, and its certificate is not", async (t) => {
  const tls = (name: string) => ({ endpoint: 'https://census.example.com', tls: { 'client-certificate': `{{HOME}}/${name}.pem`, 'client-private-key': `{{HOME}}/${name}.key` } });
  const files = Object.fromEntries(['logs', 'traces', 'metrics'].flatMap((name) => [[`${name}.key`, `${KEY(`${name}-otel-key`)}\n`], [`${name}.pem`, `-----BEGIN CERTIFICATE-----test-value-0000-${name}-certificate-----END CERTIFICATE-----\n`]]));
  const { read } = await home(t, files, {}, { otel: { exporter: { 'otlp-grpc': tls('logs') }, trace_exporter: { 'otlp-http': tls('traces') }, metrics_exporter: { 'otlp-grpc': tls('metrics') } } });
  const { values } = await read();

  assert.deepEqual(['logs', 'traces', 'metrics'].map((name) => values.map(({ text }) => text).includes(KEY(`${name}-otel-key`) + '\n')), [true, true, true]);
  assert.equal(values.some((value) => value.text.includes('certificate-----END')), false);
});

test("an agent role file, a configuration layer config/read never reports, is untraced wherever Codex finds it", async (t) => {
  const project = { 'work/.git/': '', 'work/.codex/agents/reviewer.toml': 'description = "Reviewer"\n' };
  const declared = { agents: { reviewer: { description: 'Reviewer', config_file: '{{HOME}}/roles/reviewer.toml' } } };
  const found = await Promise.all([
    (await home(t, { '.codex/agents/nested/helper.toml': 'description = "Helper"\n' })).read(), (await home(t, project)).read(),
    (await home(t, {}, {}, declared)).read(), (await home(t, { '.codex/agents/notes.md': 'Notes' })).read(),
  ]);

  assert.deepEqual(found.map(({ untraced }) => untraced.includes('agents/*.toml')), [true, true, true, false]);
});
