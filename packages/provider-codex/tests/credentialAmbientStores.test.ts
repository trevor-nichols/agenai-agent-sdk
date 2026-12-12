// ------------------------------------------------------------------------------------------------
//                credentialAmbientStores.test.ts - The stores a launched Codex reads beyond its configuration, through the public driver - Dependencies: substitutionCensus, credentialDifferential, seamsInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readCodexAmbientCredentials } from '../src/node/ambientCredentials.js';
import type { CodexProviderDiagnostic } from '../src/node/options.js';
import type { CodexJsonValue } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import { replay } from './support/credentialDifferential.js';
import { configRead, messageTurn, playTurns, streams } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';
import { createSeamsInstance, recordedCodex } from './support/seamsInstance.js';
import { credentialAmbientCases } from './support/credentialAmbientCases.js';
import { ambientHome, type CensusSite } from './support/substitutionCensus.js';

const UNSET = CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead as { config: Record<string, unknown> };
const UNTRACED = 'codex_configuration_credentials_untraced';
const STORES = credentialAmbientCases();
const store = (id: string) => STORES.find((entry) => entry.id === id)!;
const withFiles = (site: CensusSite, files: Readonly<Record<string, unknown>>): CensusSite => ({ ...site, ambient: { ...site.ambient, files: { ...site.ambient!.files, ...files } } });

/** A turn of a logged-in instance whose Codex reads `site`'s home and environment alone, saying `text`; what it published. */
async function storeTurn(site: CensusSite, text: (fill: (value: string) => string) => string) {
  const store = await ambientHome(site);
  try {
    const run = await replay({
      withoutCredentials: true, env: store.env, policy: true, answers: { 'config/read': configRead(() => store.config) },
      turnsByPrompt: { store: messageTurn([text(store.fill)]) },
    }, async (codex) => (await playTurn(codex, 'store')).published);
    return { shown: Object.values(streams(run.published)).join(''), fill: store.fill };
  } finally {
    await store.dispose();
  }
}

/** Readiness of a logged-in instance whose Codex reads `site`'s home, and what `onDiagnostic` heard. */
async function storeReadiness(site: CensusSite, configuration: Readonly<Record<string, unknown>> = {}) {
  const store = await ambientHome(site);
  const diagnostics: CodexProviderDiagnostic[] = [];
  const fixture = await createSeamsInstance({
    configuration: { homePath: store.codexHome, env: { PATH: '/usr/bin:/bin', ...store.env }, ...configuration },
    options: { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } },
    codex: (purpose) => purpose === 'probe'
      ? recordedCodex({ 'config/read': { result: { ...UNSET, config: { ...UNSET.config, ...store.config } } as CodexJsonValue } }) : undefined,
  });
  try {
    const readiness = await fixture.instance.checkReadiness();
    return { protection: JSON.parse(JSON.stringify(readiness.diagnostics)).data.outputProtection, codes: diagnostics.map(({ reasonCode }) => reasonCode) };
  } finally {
    await fixture.dispose();
    await store.dispose();
  }
}

// ------------------------------------------------------------------------------------------------
//                Learned And Untraced Stores
// ------------------------------------------------------------------------------------------------

test('a raw stored key shaped like reference syntax is learned whole: only configured text holds references (review 34 B)', async (t) => {
  const shapes = ['${TV_0000_STORED_TOKEN}', '$TV_0000_STORED_TOKEN', '${TV_0000_STORED_A} ${TV_0000_STORED_B}', 'Bearer ${TV_0000_STORED_TOKEN}'];
  const shown: string[] = [];
  for (const shape of shapes) {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-stored-shapes-')));
    t.after(() => rm(base, { recursive: true, force: true }));
    await mkdir(join(base, '.codex'), { recursive: true });
    await writeFile(join(base, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: shape }));
    const run = await replay({
      withoutCredentials: true, env: { HOME: base, CODEX_HOME: join(base, '.codex') }, policy: true, answers: { 'config/read': configRead(() => ({})) },
      turnsByPrompt: { store: messageTurn([`The stored key is ${shape} here.`]) },
    }, async (codex) => (await playTurns(codex, ['store'])).flat());
    shown.push(Object.values(streams(run.published)).join(''));
  }
  assert.deepEqual(shown, shapes.map(() => 'The stored key is [REDACTED] here.'));
});

test('a turn replaces every credential Codex reads from a static store, and leaves its ordinary values as they are', async (t) => {
  for (const site of STORES.filter((entry) => entry.handling === 'learned')) await t.test(site.id, async () => {
    const { shown, fill } = await storeTurn(site, (fill) => `Store note: ${fill(site.credential!)} beside ${site.ordinary === undefined ? 'nothing' : fill(site.ordinary)}.`);

    assert.equal(shown.includes(fill(site.credential!)), false, shown);
    if (site.ordinary !== undefined) assert.ok(shown.includes(fill(site.ordinary)), shown);
  });
});

test('readiness reports partial protection, and onDiagnostic hears why, for each store only Codex can read', async (t) => {
  for (const site of STORES.filter((entry) => entry.handling === 'untraced')) await t.test(site.id, async () => {
    const { protection, codes } = await storeReadiness(site);

    assert.deepEqual([protection, codes], [{ status: 'partial', reason: UNTRACED }, [UNTRACED]]);
  });
});

const BEDROCK_LOGIN = { auth_mode: 'bedrockAccessKeys', bedrock_access_keys: { access_key_id: 'test-value-0000-login-key-id', secret_access_key: 'test-value-0000-login-secret' } };
const withConfig = (site: CensusSite, config: Readonly<Record<string, unknown>>): CensusSite => ({ ...site, config: { ...site.config as object, ...config } });

test("every AWS profile's secret is learned whichever credential Codex signs with, a stored login it may not use included (D59)", async (t) => {
  const site = store('amazon-bedrock-runtime (default chain)');
  const login = withFiles(site, { '.codex/auth.json': BEDROCK_LOGIN });
  const routes: Readonly<Record<string, CensusSite>> = {
    'a Bedrock login while CODEX_ACCESS_TOKEN is set': { ...login, env: { CODEX_ACCESS_TOKEN: 'test-value-0000-codex-access-token' } },
    'a Bedrock login that forced_login_method refuses': withConfig(login, { forced_login_method: 'chatgpt' }),
    'a Bedrock login Codex cannot parse': withFiles(site, { '.codex/auth.json': { ...BEDROCK_LOGIN, tokens: 'not-an-object' } }),
    'AWS_BEARER_TOKEN_BEDROCK': { ...site, env: { AWS_BEARER_TOKEN_BEDROCK: 'test-value-0000-env-bearer-token' } },
    'a Bedrock login under the keyring store': withConfig(login, { cli_auth_credentials_store: 'keyring' }),
  };
  for (const [name, route] of Object.entries(routes)) await t.test(name, async () => {
    const { shown, fill } = await storeTurn(route, (fill) => `Profile: ${fill(site.credential!)}.`);

    assert.equal(shown.includes(fill(site.credential!)), false, shown);
  });
});

test("LocalStack's and moto's placeholder keys stay ordinary text on every route, below the 8-character floor (D59)", async (t) => {
  const site = store('AWS placeholders');
  const routes: Readonly<Record<string, CensusSite>> = {
    'aws.credential_export': withConfig(site, { model_providers: { 'amazon-bedrock': { aws: { credential_export: { command: 'census-export' } } } } }),
    'Bedrock keys beside OPENAI_API_KEY with no auth_mode': withFiles(site, { '.codex/auth.json': { OPENAI_API_KEY: 'sk-test-value-0000-openai-login', bedrock_access_keys: BEDROCK_LOGIN.bedrock_access_keys } }),
    'an inactive profile naming amazon-bedrock': withConfig(site, { model_provider: 'openai', profiles: { bedrock: { model_provider: 'amazon-bedrock' } } }),
    'LocalStack keys in the environment': { ...site, env: { AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test', AWS_SESSION_TOKEN: 'testing' } },
  };
  for (const [name, route] of Object.entries(routes)) await t.test(name, async () => {
    const { shown } = await storeTurn(route, () => site.ordinary!);

    assert.equal(shown, site.ordinary);
  });
});

test('a Bedrock route with no static AWS keys anywhere may reach instance metadata, so protection is partial, for either built-in', async (t) => {
  for (const provider of ['amazon-bedrock', 'amazon-bedrock-runtime']) await t.test(provider, async () => {
    const { protection, codes } = await storeReadiness({ ...withConfig(store('AWS environment route'), { model_provider: provider }), env: {} });

    assert.deepEqual([protection, codes], [{ status: 'partial', reason: UNTRACED }, [UNTRACED]]);
  });
});

test('a backend login keeps the remote catalog unseen, from CODEX_ACCESS_TOKEN or auth.json, and features.plugins off ends it', async (t) => {
  const site = store('features.remote_plugin (CODEX_ACCESS_TOKEN)');
  const bundle = store('features.remote_plugin (cached bundles)');
  const logins: Readonly<Record<string, [CensusSite, boolean, boolean]>> = {
    'CODEX_ACCESS_TOKEN, plugins on': [site, true, true],
    'CODEX_ACCESS_TOKEN, plugins off': [site, false, false],
    'an agent identity in auth.json': [withFiles(bundle, { '.codex/auth.json': { auth_mode: 'agentIdentity', agent_identity: { agent_private_key: 'test-value-0000-agent-record-key' } } }), true, true],
    'a personal access token in auth.json': [withFiles(bundle, { '.codex/auth.json': { auth_mode: 'personalAccessToken', personal_access_token: 'test-value-0000-personal-access-token' } }), true, true],
    'an API key in auth.json': [withFiles(bundle, { '.codex/auth.json': { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test-value-0000-auth-api-key' } }), true, false],
  };
  for (const [name, [login, plugins, expected]] of Object.entries(logins)) await t.test(name, async () => {
    const home = await ambientHome(withConfig(login, { features: { remote_plugin: true, plugins } }));
    try {
      const ambient = await readCodexAmbientCredentials({ codexHome: home.codexHome, env: home.env }, home.config, undefined, AbortSignal.timeout(10_000));

      assert.equal(ambient.untraced.includes('features.remote_plugin'), expected, JSON.stringify(ambient.untraced));
    } finally {
      await home.dispose();
    }
  });
});

test('features.plugins off turns the remote catalog off, so a backend login leaves protection whole', async () => {
  const site = store('features.remote_plugin');
  const { protection, codes } = await storeReadiness(withConfig(site, { features: { remote_plugin: true, plugins: false } }));

  assert.deepEqual([protection, codes], [undefined, []]);
});

test("an Authorization header from an unset or blank variable is one Codex never sends, so the server may hold OAuth tokens unseen", async (t) => {
  const site = store('mcp_oauth_credentials_store (auto)');
  const server = { ...(site.config as { mcp_servers: Record<string, object> }).mcp_servers.census_http, env_http_headers: { Authorization: 'CENSUS_MCP_AUTHORIZATION' } };
  const cases: Readonly<Record<string, [Readonly<Record<string, string>>, boolean]>> = {
    unset: [{}, true], blank: [{ CENSUS_MCP_AUTHORIZATION: '  ' }, true], set: [{ CENSUS_MCP_AUTHORIZATION: 'Bearer test-value-0000-mcp-authorization' }, false],
  };
  for (const [name, [env, partial]] of Object.entries(cases)) await t.test(name, async () => {
    const { protection } = await storeReadiness({ ...withConfig(site, { mcp_servers: { census_http: server } }), env });

    assert.deepEqual(protection, partial ? { status: 'partial', reason: UNTRACED } : undefined);
  });
});

test('an instance that supplies its API key keeps an ephemeral store whole: the only login Codex holds is the one it was given', async () => {
  const { protection, codes } = await storeReadiness(store('cli_auth_credentials_store (ephemeral)'), { credentials: { apiKey: 'sk-test-value-0000-ephemeral' } });

  assert.deepEqual([protection, codes], [undefined, []]);
});

test('a cached remote plugin is learned under every backend login, not only ChatGPT', async (t) => {
  const site = store('features.remote_plugin (cached bundles)');
  const logins = { 'agent identity': { auth_mode: 'agentIdentity', agent_identity: { agent_private_key: 'test-value-0000-agent-record-key' } },
    'personal access token': { auth_mode: 'personalAccessToken', personal_access_token: 'test-value-0000-personal-access-token' } };
  for (const [name, auth] of Object.entries(logins)) await t.test(name, async () => {
    const { shown, fill } = await storeTurn(withFiles(site, { '.codex/auth.json': auth }), (fill) => `Remote: ${fill(site.credential!)}.`);

    assert.equal(shown.includes(fill(site.credential!)), false, shown);
  });
});

test('a ChatGPT login with remote plugins turned off reads every plugin Codex enables, so protection stays whole', async () => {
  const site = STORES.find((entry) => entry.id === 'features.remote_plugin')!;
  const { protection, codes } = await storeReadiness({ ...site, config: { ...site.config as object, features: { remote_plugin: false } } });

  assert.deepEqual([protection, codes], [undefined, []]);
});

// ------------------------------------------------------------------------------------------------
//                Refreshed Tokens
// ------------------------------------------------------------------------------------------------
