// ------------------------------------------------------------------------------------------------
//                authenticationRoutes.test.ts - Both routes OpenCode authenticates by, reported without secrets (D32)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { openCodeRecordingPath } from '../src/testing/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_KEY, type OpenCodeHarness } from './support/harness.js';

type Integrations = { data: { id: string; connections: Record<string, unknown>[] }[] };

/** OpenCode 2.2.5's recorded integration list, with the connections a test gives each integration. */
function integrations(connections: Readonly<Record<string, readonly Record<string, unknown>[]>>): Integrations {
  const recorded = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')).integrations as Integrations;
  return { ...recorded, data: recorded.data.map((entry) => ({ ...entry, connections: [...(connections[entry.id] ?? [])] })) };
}

const SAVED_KEY = 'sk-proj-SavedAccountKey0123456789';
const ACCOUNT = { type: 'credential', id: 'cred_saved0001', label: 'Work account', method: 'oauth', key: SAVED_KEY };
const ENVIRONMENT = { type: 'env', name: 'ANTHROPIC_API_KEY', value: 'sk-ant-EnvironmentValue0123456789' };
const harnessLogin = { driverConfiguration: { credentials: 'harness-login' } } as const;

const readiness = async (harness: OpenCodeHarness) => {
  const checked = await harness.checkReadiness();
  return { checked, authentication: (checked.diagnostics.data as { authentication: Record<string, unknown> }).authentication };
};

test('a saved account and an environment connection are reported from OpenCode\'s own server, without secrets', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations({ openai: [ACCOUNT], anthropic: [ENVIRONMENT] }) },
    harnessLogin);
  try {
    const { checkedAt: _checkedAt, ...state } = await harness.instance.authenticationState!.read();
    assert.deepEqual(state, { status: 'authenticated', method: 'harness_login', accountLabel: 'Work account' });
    const { checked, authentication } = await readiness(harness);
    assert.equal(checked.status, 'ready');
    assert.deepEqual(authentication.connections, [
      { integrationId: 'anthropic', type: 'environment', variable: 'ANTHROPIC_API_KEY' },
      { integrationId: 'openai', type: 'account', method: 'oauth', label: 'Work account' },
    ]);
    const serialized = JSON.stringify([checked, await harness.instance.authenticationState!.read()]);
    // The provider learns the saved accounts' keys (A4, `GET /api/credential`) for redaction only: readiness keeps none.
    assert.ok(harness.requests().some((entry) => entry.method === 'GET' && entry.path === '/api/credential'));
    for (const secret of [SAVED_KEY, ENVIRONMENT.value, 'sk-scripted-stored-key-0001']) assert.ok(!serialized.includes(secret), 'no key OpenCode returned is kept');
  } finally {
    await harness.dispose();
  }
});

test('with no connection at all, the logged-in route reports missing credentials and OpenCode\'s own logins', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations({}) }, harnessLogin);
  try {
    assert.equal((await harness.instance.authenticationState!.read()).status, 'unauthenticated');
    const { checked, authentication } = await readiness(harness);
    assert.equal(checked.status, 'missing_credentials');
    assert.equal(checked.reason?.code, 'opencode_login_required');
    assert.deepEqual(authentication, {
      route: 'harness_login', connections: [],
      loginMethodIds: ['openai:chatgpt-token-sharing', 'openai:chatgpt-browser', 'openai:chatgpt-headless', 'opencode:device'],
      modelProvider: { id: 'openai', active: false },
    });
  } finally {
    await harness.dispose();
  }
});

const BIG_PICKLE = { id: 'big-pickle', providerID: 'opencode', name: 'Big Pickle' };

test('OpenCode\'s free default model needs no account: with no connection, the logged-in route is ready and authenticated', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations({}), defaultModel: BIG_PICKLE }, harnessLogin);
  try {
    const { checkedAt: _checkedAt, ...state } = await harness.instance.authenticationState!.read();
    assert.deepEqual(state, { status: 'authenticated', method: 'harness_login' });
    const { checked, authentication } = await readiness(harness);
    assert.equal(checked.status, 'ready');
    assert.deepEqual([authentication.connections, authentication.modelProvider], [[], { id: 'opencode', active: true }]);
  } finally {
    await harness.dispose();
  }
});

test('a configured model whose provider OpenCode has not activated still needs a login, whatever OpenCode\'s default', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations({}), defaultModel: BIG_PICKLE,
    config: [{ type: 'document', path: '/home/member/.config/opencode/opencode.json', info: { model: { providerID: 'openai', model: 'gpt-6.1-terra' } } }] },
  harnessLogin);
  try {
    assert.equal((await harness.instance.authenticationState!.read()).status, 'unauthenticated');
    const { checked, authentication } = await readiness(harness);
    assert.equal(checked.status, 'missing_credentials');
    assert.deepEqual(authentication.modelProvider, { id: 'openai', active: false });
  } finally {
    await harness.dispose();
  }
});

test('an environment connection for the model integration authenticates with an API key', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations({ openai: [{ ...ENVIRONMENT, name: 'OPENAI_API_KEY' }] }) }, harnessLogin);
  try {
    const state = await harness.instance.authenticationState!.read();
    assert.deepEqual([state.status, state.method, state.accountLabel], ['authenticated', 'api_key', undefined]);
  } finally {
    await harness.dispose();
  }
});

test('providerEnv reports the API-key route with variable names only', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations({}) },
    { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: OPENCODE_TEST_KEY, OPENROUTER_API_KEY: 'sk-or-0123456789' } } } });
  try {
    const state = await harness.instance.authenticationState!.read();
    assert.deepEqual([state.status, state.method], ['authenticated', 'api_key']);
    const { checked, authentication } = await readiness(harness);
    assert.equal(checked.status, 'ready');
    assert.deepEqual(authentication, { route: 'provider_env', variables: ['OPENAI_API_KEY', 'OPENROUTER_API_KEY'], connections: 'unknown' });
    assert.ok(!JSON.stringify(checked).includes(OPENCODE_TEST_KEY) && !JSON.stringify(checked).includes('sk-or-0123456789'));
  } finally {
    await harness.dispose();
  }
});

test('readiness before the first probe reports connections as unknown and starts no server', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations({}) }, harnessLogin);
  try {
    const { checked, authentication } = await readiness(harness);
    assert.equal(checked.status, 'ready');
    assert.deepEqual(authentication, { route: 'harness_login', connections: 'unknown' });
    assert.deepEqual(harness.requests().map((entry) => entry.kind), ['version'], 'only `opencode --version` ran');
  } finally {
    await harness.dispose();
  }
});

for (const [count, scenario, connections, expected] of [
  [63, 'two usable accounts', [ACCOUNT, { ...ACCOUNT, id: 'cred_other' }], { status: 'unknown' }],
  [63, 'a mixed account and key route', [ACCOUNT, ENVIRONMENT], { status: 'unknown' }],
  [64, 'an environment-only route', [ENVIRONMENT], { status: 'authenticated', method: 'api_key' }],
  [64, 'a single account', [ACCOUNT], { status: 'authenticated', method: 'harness_login', accountLabel: ACCOUNT.label }],
] as const) {
  test(`readiness truncation after ${count} unrelated entries preserves evidence for ${scenario}`, async () => {
    const unrelated = Array.from({ length: count }, (_, index) => ({ ...ACCOUNT, id: `cred_other_${index}` }));
    const harness = await createOpenCodeHarness({ events: ['native-turn'],
      integrations: integrations({ anthropic: unrelated, openai: connections }) }, harnessLogin);
    try {
      const { checkedAt: _checkedAt, ...state } = await harness.instance.authenticationState!.read();
      assert.deepEqual(state, expected);
      const { authentication } = await readiness(harness);
      assert.ok(Array.isArray(authentication.connections));
      assert.equal(authentication.connections.length, 64);
      assert.ok(!JSON.stringify(authentication).includes('cred_other_'));
    } finally {
      await harness.dispose();
    }
  });
}
