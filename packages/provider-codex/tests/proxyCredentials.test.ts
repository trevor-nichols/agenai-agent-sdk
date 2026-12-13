import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexJsonObject } from '../src/node/protocol.js';
import { withPlantingInstance } from './support/displayPlanting.js';
import { messageTurn } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';
import { at, receipt } from './support/turnStartScript.js';
import { turnCompleted, turnStarted } from './support/subagentTurn.js';

const SECRET = 'test-value-0000-review_host_token';
const VARIABLE = 'REVIEW_HOST_TOKEN';
const ORDINARY = 'visible-proxy-metadata-012345';
const proxy = (action: CodexJsonObject) => ({ permissions: { named: { network: { mitm: { version: 2, actions: { review: action } } } } } });
const broker = { features: { network_proxy: { credentials: { vendor: { env: [VARIABLE] } } } } };
const routes: readonly [string, CodexJsonObject][] = [
  ['injected header', proxy({ inject_request_headers: [{ name: 'authorization', secret_env_var: VARIABLE, placeholder: 'placeholder', comment: 'ORDINARY_PROXY_NOTE' }] })],
  ...['secret_access_key', 'session_token'].map((field): [string, CodexJsonObject] => [
    `SigV4 ${field}`, proxy({ aws_sigv4: { [field]: { env_var: VARIABLE }, region: 'ORDINARY_PROXY_NOTE' } }),
  ]),
  ['body replacement', proxy({ body_secret_substitution: { replacements: [{ placeholder: 'supplied-placeholder-00000', secret: { env_var: VARIABLE } }] } })],
  ['credential broker', broker],
  ['profile credential broker', { profiles: { named: broker } }],
];

for (const [route, config] of routes) {
  const credential = route === 'injected header' ? 'qZ9!!' : SECRET;
  const split = Math.floor(credential.length / 2);
  test(`the ${route} environment reference guards an echo and leaves unrelated variables visible`, async () => {
    const replay = (enabled: boolean) => withPlantingInstance({
      withoutCredentials: !enabled, policy: true,
      env: { ...(enabled ? { [VARIABLE]: credential } : {}), ORDINARY_PROXY_NOTE: ORDINARY },
      answers: { 'config/read': ({ id }) => ({ id, result: { config } }) },
      react(message) {
        if (!('method' in message && 'id' in message) || message.method !== 'turn/start') return undefined;
        const thread = String(message.params?.threadId);
        const turn = 'proxy-credential-turn';
        return [receipt(message.id, turn), turnStarted(thread, turn),
          at(thread, turn, 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: `header ${credential.slice(0, split)}` }),
          at(thread, turn, 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: `${credential.slice(split)} ${ORDINARY}` }),
          turnCompleted(thread, turn)];
      },
    }, async (codex) => {
      const result = await playTurn(codex, 'proxy-credential');
      assert.equal(result.failure, undefined);
      return {
        text: result.events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join(''),
        public: JSON.stringify([result.published, codex.callbacks]),
      };
    });
    const [baseline, guarded] = await Promise.all([replay(false), replay(true)]);
    assert.equal(baseline.text, `header ${credential} ${ORDINARY}`);
    assert.equal(guarded.text, baseline.text.replace(credential, '[REDACTED]'));
    assert.equal(guarded.public.includes(credential), false);
  });
}

test('AWS access key IDs, gateway metadata and substituted routing headers stay visible beside secret values', async () => {
  const ids = ['example-environment-access-id', 'example-proxy-access-id'];
  const metadata = ['https://gateway.example.invalid/v1', 'region-fixture-west', 'gateway-project-id', 'warehouse-project', 'acct-123456789'];
  const [url, region, gatewayId, project, accountId] = metadata;
  const places = [...ids, ...metadata];
  const raw = `${places.join(' ')} ${SECRET}`;
  await withPlantingInstance({ harnessLogin: true, policy: true,
    env: { AWS_ACCESS_KEY_ID: ids[0], PROXY_ACCESS_ID: ids[1], PROXY_SECRET: SECRET, ROUTING_REGION: region,
      ROUTING_PROJECT: project, AZURE_CLIENT_ID: accountId, AUTH_TOKEN: SECRET },
    answers: { 'config/read': ({ id }) => ({ id, result: { config: {
      ...proxy({ aws_sigv4: { access_key_id: { env_var: 'PROXY_ACCESS_ID' }, secret_access_key: { env_var: 'PROXY_SECRET' }, region } }),
      model_providers: { [gatewayId!]: { base_url: url, env_http_headers: { 'X-Region': 'ROUTING_REGION', 'X-Api-Key': 'AUTH_TOKEN' } } },
      mcp_servers: { gateway: { url, oauth: { client_id: accountId }, env_http_headers: { 'X-Project': 'ROUTING_PROJECT' } } },
      otel: { exporter: { 'otlp-http': { endpoint: url, headers: { 'X-Project': '${ROUTING_PROJECT}', authorization: 'Bearer ${AUTH_TOKEN}' } } } },
    } } }) }, turnsByPrompt: { echo: messageTurn([raw]) },
  }, async (codex) => {
    const result = await playTurn(codex, 'echo');
    assert.equal(result.failure, undefined);
    const text = result.events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
    assert.equal(text, `${places.join(' ')} [REDACTED]`);
  });
});


test('managed-only permission profiles report partial output protection and declared values stay guarded', async () => {
  const profileName = 'managed-proxy-private-fixture';
  const credential = 'test-value-0000-corp_proxy_secret';
  const reason = 'codex_managed_permission_profile_credentials_undiscoverable';
  const run = (visible: boolean, selected: 'default' | 'allowlist' | 'config-default' | 'config-only', declare: boolean) => withPlantingInstance({
    withoutCredentials: !declare, extraSecretValues: [credential], env: { CORP_PROXY_SECRET: credential }, policy: true,
    answers: {
      'config/read': ({ id }) => ({ id, result: { config: {
        permissions: visible ? { [profileName]: {} } : null,
        ...(selected.startsWith('config-') ? { default_permissions: profileName } : {}),
      } } }),
      'configRequirements/read': ({ id }) => selected === 'config-only'
        ? { id, error: { code: -32601, message: 'Method not found' } } : ({ id, result: { requirements: {
        defaultPermissions: selected === 'default' ? profileName : ':workspace',
        allowedPermissionProfiles: selected === 'allowlist' ? { [profileName]: true, 'disabled-profile': false } : null,
      } } }),
    },
    react(message) {
      if (!('method' in message && 'id' in message) || message.method !== 'turn/start') return undefined;
      const thread = String(message.params?.threadId);
      const turn = 'managed-proxy-turn';
      return [receipt(message.id, turn), turnStarted(thread, turn),
        at(thread, turn, 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: `header ${credential}` }),
        turnCompleted(thread, turn)];
    },
  }, async (codex) => {
    const readiness = await codex.instance.checkReadiness();
    assert.equal(readiness.status, 'ready');
    const diagnostics = readiness.diagnostics?.data;
    const protection = diagnostics !== null && typeof diagnostics === 'object' && !Array.isArray(diagnostics)
      ? (diagnostics as CodexJsonObject).outputProtection : undefined;
    assert.deepEqual(protection, visible ? undefined : { status: 'partial', reason });
    const notices = codex.callbacks.filter((entry) => typeof entry === 'object' && entry !== null
      && 'reasonCode' in entry && entry.reasonCode === reason);
    assert.equal(notices.length, visible ? 0 : 1);
    assert.ok(!JSON.stringify([notices, readiness]).includes(profileName));
    const result = await playTurn(codex, 'managed-proxy');
    assert.equal(result.failure, undefined);
    assert.equal(result.events.at(-1)?.type, 'turn.completed');
    return result.events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
  });
  for (const selection of ['config-default', 'config-only', 'default', 'allowlist'] as const) {
    const [baseline, declared, visible] = await Promise.all([
      run(false, selection, false), run(false, selection, true), run(true, selection, true),
    ]);
    assert.equal(baseline, `header ${credential}`);
    assert.equal(declared, 'header [REDACTED]');
    assert.equal(visible, declared);
  }
});
