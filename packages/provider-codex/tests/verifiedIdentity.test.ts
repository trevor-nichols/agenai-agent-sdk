// ------------------------------------------------------------------------------------------------
//                verifiedIdentity.test.ts - Private Codex account and destination proof
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { CodexAppServerClient } from '../src/node/client.js';
import type { CodexJsonObject, CodexJsonValue } from '../src/node/protocol.js';
import { createScriptedCodexAppServerTransport } from '../src/node/transport.js';
import { readVerifiedCodexIdentity } from '../src/node/verification/identity.js';
import { verificationAccount } from './support/verificationPeer.js';

const SIGNED_IN = verificationAccount('private-user', 'private-workspace');
const KEY = { account: { type: 'apiKey' }, requiresOpenaiAuth: true, userId: null, workspaceRouting: null };
const CONFIG = {
  config: { model_provider: 'openai', model_providers: {}, chatgpt_base_url: 'https://chatgpt.com/backend-api/', openai_base_url: null },
  layers: [{ name: { type: 'user' }, config: { model_provider: 'openai' } }, { name: { type: 'system' }, config: {} }] as const,
};
const PROVIDER = { id: 'openai', name: 'OpenAI', canEdit: false, baseUrl: null, settings: { type: 'openai' } };
const PROVIDERS = { defaultProviderId: 'openai', canChangeDefault: false, data: [PROVIDER] };

interface Observation {
  readonly account?: CodexJsonValue;
  readonly config?: CodexJsonValue;
  readonly providers?: CodexJsonValue;
  readonly route?: 'chatgpt' | 'api_key';
  readonly failure?: 'account/read' | 'config/read' | 'modelProvider/list';
}

async function observe({ account = SIGNED_IN, config = CONFIG, providers = PROVIDERS, route = 'chatgpt', failure }: Observation = {}) {
  const replies: Record<string, CodexJsonValue> = {
    'account/read': account, 'config/read': config, 'modelProvider/list': providers,
  };
  const transport = createScriptedCodexAppServerTransport();
  const client = new CodexAppServerClient({ transport: {
    ...transport,
    async send(message) {
      await transport.send(message);
      if (!('id' in message) || !('method' in message)) return;
      const { id, method } = message;
      if (method === failure) transport.push({ id, error: { code: -32601, message: 'private-user@private.invalid' } });
      else transport.push({ id, result: replies[method] ?? null });
    },
  } });
  try {
    const result = await readVerifiedCodexIdentity(client, '/project', route, AbortSignal.timeout(2_000), () => {
      assert.equal(transport.sentMessages.length, 1, 'check the account before reading the destination');
    });
    assert.deepEqual(transport.sentMessages.map((message) => 'method' in message && [message.method, message.params]), [
      ['account/read', { refreshToken: false }], ['config/read', { cwd: '/project', includeLayers: true }], ['modelProvider/list', {}],
    ]);
    assert.deepEqual(result.config, config);
    return result;
  } finally {
    await client.close();
  }
}

test('private comparison uses exact top-level user, workspace and routing, independent of profile labels', async () => {
  const original = await observe();
  const renamed = await observe({ account: { ...SIGNED_IN, account: {
    type: 'chatgpt', email: 'private-email@private.invalid', workspaceName: 'Another name', planType: 'pro',
  } } });
  assert.deepEqual(renamed.sensitive, ['private-user', 'private-workspace', 'private-email@private.invalid']);
  assert.equal(original.identity, renamed.identity);
  assert.notEqual(original.identity, (await observe({ account: { ...SIGNED_IN, userId: 'Private-user' } })).identity);
  assert.notEqual(original.identity, (await observe({ account: verificationAccount('private-user', 'another') })).identity);
  for (const policy of ['us', 'us_cr']) {
    const workspaceRouting = { ...SIGNED_IN.workspaceRouting, accountRoutingOverride: policy };
    assert.notEqual(original.identity, (await observe({ account: { ...SIGNED_IN, workspaceRouting } })).identity);
  }
});

test('an unset provider is qualified by the native default and the matching workspace restriction', async () => {
  await observe({ config: { ...CONFIG, config: {
    ...CONFIG.config, model_provider: null, forced_login_method: 'chatgpt', forced_chatgpt_workspace_id: ['private-workspace'],
  } } });
});

test('bounded identity fields cannot be recovered from a nested account, plan or email', async () => {
  for (const field of [null, 7, '', 'a b', ' padded', 'line\n', 'x'.repeat(513)]) {
    const account = { ...SIGNED_IN.account, userId: 'nested', email: 'private-email@private.invalid', chatgptAccountId: 'nested' };
    await assert.rejects(observe({ account: { ...SIGNED_IN, account, userId: field } }), { message: 'identity_unavailable' });
    const workspaceRouting = { ...SIGNED_IN.workspaceRouting, chatgptAccountId: field };
    await assert.rejects(observe({ account: { ...SIGNED_IN, account, workspaceRouting } }), { message: 'identity_unavailable' });
  }
  await observe({ account: verificationAccount('u'.repeat(512), 'w'.repeat(512)) });
});

test('authentication must be required, unambiguous and match the requested route', async () => {
  for (const account of [null, KEY, { ...SIGNED_IN, requiresOpenaiAuth: 'true' }, { ...SIGNED_IN, requiresOpenaiAuth: false },
    { ...SIGNED_IN, account: null }, { ...SIGNED_IN, workspaceRouting: null }, { ...SIGNED_IN, account: { type: 'gcp' } }]) {
    await assert.rejects(observe({ account }), { message: 'identity_unavailable' });
  }
  for (const account of [SIGNED_IN, { ...KEY, userId: 'other' }, { ...KEY, workspaceRouting: SIGNED_IN.workspaceRouting }]) {
    await assert.rejects(observe({ account, route: 'api_key' }), { message: 'identity_unavailable' });
  }
});

test('only the qualified workspace origin and known routing policies are admitted', async () => {
  for (const change of [
    { backendOrigin: null }, { backendOrigin: 'https://chatgpt.com.private.invalid' },
    { backendOrigin: 'https://user@chatgpt.com' }, { accountRoutingOverride: null }, { accountRoutingOverride: 'unknown' },
  ]) {
    const workspaceRouting = { ...SIGNED_IN.workspaceRouting, ...change };
    await assert.rejects(observe({ account: { ...SIGNED_IN, workspaceRouting } }), { message: 'route_unverified' });
  }
});

test('ChatGPT needs positive configuration readback and cannot mask a competing layer', async () => {
  const conflicting: CodexJsonObject[] = [
    { model_provider: 'proxy' }, { model_providers: { openai: { base_url: 'https://private.invalid' } } },
    { chatgpt_base_url: 'https://chatgpt.com/backend-api/?other' }, { openai_base_url: 'https://api.openai.com/v1' },
    { forced_login_method: 'api' }, { forced_chatgpt_workspace_id: 'other' }, { forced_chatgpt_workspace_id: ['other'] },
    { forced_chatgpt_workspace_id: ['private-workspace', 1] },
    { profiles: { alternate: {} } }, { profile: 'alternate' },
  ];
  for (const change of conflicting) {
    const config = { ...CONFIG.config, ...change };
    await assert.rejects(observe({ config: { ...CONFIG, config } }), { message: 'route_unverified' });
    const layers = [...CONFIG.layers, { name: { type: 'project' }, config: change }];
    await assert.rejects(observe({ config: { ...CONFIG, layers } }), { message: 'route_unverified' });
  }
  for (const missing of Object.keys(CONFIG.config)) {
    const config = Object.fromEntries(Object.entries(CONFIG.config).filter(([name]) => name !== missing));
    await assert.rejects(observe({ config: { ...CONFIG, config } }), { message: 'route_unverified' });
  }
  for (const layers of [null, [], [{}], [{ name: { type: 'user', profile: 'other' }, config: {} }]]) {
    await assert.rejects(observe({ config: { ...CONFIG, layers } }), { message: 'route_unverified' });
  }
});

test('a ChatGPT route needs the sole built-in provider and its qualified native default', async () => {
  const changed = (change: CodexJsonObject) => ({ ...PROVIDERS, data: [{ ...PROVIDER, ...change }] });
  for (const providers of [
    { ...PROVIDERS, defaultProviderId: 'other' }, { ...PROVIDERS, data: [PROVIDER, PROVIDER] },
    { ...PROVIDERS, data: [{ id: 'openai', settings: PROVIDER.settings }] },
    changed({ id: 'other' }), changed({ settings: { type: 'customGateway' } }),
    changed({ settings: { type: 'openai', auth: 'private' } }), changed({ baseUrl: 'https://private.invalid' }),
  ]) await assert.rejects(observe({ providers }), { message: 'route_unverified' });
});

test('the key route still requires the MS003 endpoint and ephemeral launch evidence', async () => {
  const flags = { openai_base_url: 'https://api.openai.com/v1', cli_auth_credentials_store: 'ephemeral' };
  const config = { config: { ...CONFIG.config, ...flags }, layers: [{ name: { type: 'sessionFlags' }, config: flags }] };
  const providers = { ...PROVIDERS, data: [{ ...PROVIDER, baseUrl: flags.openai_base_url }] };
  const key = { account: KEY, route: 'api_key' } as const;
  await assert.rejects(observe({ ...key, config }), { message: 'route_unverified' });
  await assert.rejects(observe({ ...key, providers }), { message: 'route_unverified' });
  assert.deepEqual((await observe({ ...key, config, providers })).sensitive, []);
});

test('failed reads expose only static reasons', async () => {
  await assert.rejects(observe({ failure: 'account/read' }), { message: 'identity_unavailable' });
  await assert.rejects(observe({ failure: 'config/read' }), { message: 'route_unverified' });
  await assert.rejects(observe({ failure: 'modelProvider/list' }), { message: 'route_unverified' });
});
