// ------------------------------------------------------------------------------------------------
//                signOut.test.ts - OpenCode's own sign-out removes only this instance's integration's accounts
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { openCodeRecordingPath, type OpenCodeScriptedScenario } from '../src/testing/index.js';
import { createOpenCodeHarness, type OpenCodeHarness } from './support/harness.js';

const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
/** OpenCode's recorded provider records (`opencode`, `openai`) and Anthropic's, each naming its integration. */
const providers = { data: [...catalogs.providers.data, { id: 'anthropic', integrationID: 'anthropic', name: 'Anthropic' }] };

/** One OpenAI account, an Anthropic one, and an OpenRouter variable OpenCode found in its environment. */
function integrations() {
  const connections: Record<string, unknown[]> = {
    openai: [{ type: 'credential', id: 'cred_openai_key', label: 'OpenAI', method: 'key' }],
    anthropic: [{ type: 'credential', id: 'cred_anthropic', label: 'Anthropic', method: 'key' }],
    openrouter: [{ type: 'env', name: 'OPENROUTER_API_KEY' }],
  };
  const data = catalogs.integrations.data.map((entry: { id: string }) => ({ ...entry, connections: connections[entry.id] ?? [] }));
  for (const id of Object.keys(connections)) {
    if (!data.some((entry: { id: string }) => entry.id === id)) data.push({ id, name: id, methods: [], connections: connections[id] });
  }
  return { ...catalogs.integrations, data };
}

/** OpenCode's configuration documents with `model` set, as `GET /api/config` returns them. */
const configured = (model: unknown) => [{ type: 'global', path: '/home/agenai/.config/opencode/opencode.json', info: { model } }];

/** The user changes OpenCode's default model: every OpenCode the instance starts from now on reports it. */
function changeDefaultModel(harness: OpenCodeHarness, providerID: string) {
  const path = join(harness.root, 'bin', 'opencode-peer', 'scenario.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), defaultModel: { id: 'model', providerID } }));
}

async function loggedIn(scenario: Partial<OpenCodeScriptedScenario> = {}) {
  return createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers, ...scenario },
    { driverConfiguration: { credentials: 'harness-login' } });
}

function signOut(harness: OpenCodeHarness) {
  const port = harness.instance.adapter.authentication;
  assert.ok(port.kind === 'supported' && port.signOut, 'the logged-in route offers OpenCode\'s sign-out');
  return port.signOut();
}

const removals = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'DELETE' && entry.path.startsWith('/api/credential/')).map((entry) => entry.path).sort();

test('sign-out removes only the accounts of the integration of OpenCode\'s default model; other logins stay', async () => {
  const harness = await loggedIn();
  try {
    const outcome = await signOut(harness);
    assert.deepEqual(outcome, { status: 'completed' });
    assert.deepEqual(removals(harness), ['/api/credential/cred_openai_key']);
    const { checkedAt: _checkedAt, ...state } = await harness.instance.authenticationState!.read();
    assert.deepEqual(state, { status: 'unauthenticated' }, 'the unrelated Anthropic login cannot authenticate the OpenAI model');
    assert.ok(!JSON.stringify([outcome, state]).includes('sk-scripted-stored-key-0001'), 'no saved key reaches sign-out\'s answer or the state');
    const sent = harness.requests().filter((entry) => entry.kind === 'request').map((entry) => `${entry.method} ${entry.path}`);
    const removed = Math.max(...sent.map((entry, index) => (entry.startsWith('DELETE /api/credential/') ? index : -1)));
    assert.ok(sent.slice(removed + 1).includes('GET /api/credential'), 'the saved accounts are read again after the removals (A4)');
  } finally {
    await harness.dispose();
  }
});

test('signing out of a saved OpenCode account leaves its free models, which need none: OpenCode still authenticates the instance', async () => {
  const zen = { type: 'credential', id: 'cred_opencode_zen', label: 'OpenCode Zen', method: 'key' };
  const harness = await loggedIn({ defaultModel: { id: 'big-pickle', providerID: 'opencode', name: 'Big Pickle' },
    integrations: { ...catalogs.integrations, data: catalogs.integrations.data.map((entry: { id: string }) =>
      ({ ...entry, connections: entry.id === 'opencode' ? [zen] : [] })) } });
  try {
    assert.deepEqual(await signOut(harness), { status: 'completed' });
    assert.deepEqual(removals(harness), ['/api/credential/cred_opencode_zen']);
    const { checkedAt: _checkedAt, ...state } = await harness.instance.authenticationState!.read();
    assert.deepEqual(state, { status: 'authenticated', method: 'harness_login' });
  } finally {
    await harness.dispose();
  }
});

test('a connection of a kind the provider does not know is never taken for no account: sign-out fails and names `opencode auth logout`', async () => {
  const future = { type: 'passkey', id: 'pky_future0001', label: 'Future sign-in' };
  const harness = await loggedIn({ integrations: { ...catalogs.integrations, data: catalogs.integrations.data.map((entry: { id: string }) =>
    ({ ...entry, connections: entry.id === 'openai' ? [{ type: 'credential', id: 'cred_openai_key', label: 'OpenAI', method: 'key' }, future] : [] })) } });
  try {
    const result = await signOut(harness);
    assert.deepEqual([result.status, result.error?.code], ['failed', 'opencode_sign_out_connection_unrecognized']);
    assert.match(result.error?.message ?? '', /opencode auth logout/u);
    assert.deepEqual(removals(harness), [], 'an unknown connection prevents any deletion');
  } finally {
    await harness.dispose();
  }
});

test('a model set in OpenCode\'s configuration decides the integration: only its provider\'s account is removed', async () => {
  const harness = await loggedIn({ config: configured({ providerID: 'anthropic', model: 'claude-sonnet-4-5' }) });
  try {
    assert.deepEqual(await signOut(harness), { status: 'completed' });
    assert.deepEqual(removals(harness), ['/api/credential/cred_anthropic']);
  } finally {
    await harness.dispose();
  }
});

for (const [label, scenario] of [
  ['OpenCode has neither a configured nor a default model', { defaultModel: null }],
  ['the configured model\'s provider is one OpenCode does not know', { config: configured({ providerID: 'mystery', model: 'm' }) }],
  ['the configured model cannot be read', { config: configured(42) }],
  ['one configuration document\'s model cannot be read, though a later one can',
    { config: [...configured(42), ...configured({ providerID: 'anthropic', model: 'claude-sonnet-4-5' })] }],
  ['OpenCode\'s configuration is not a list of documents', { config: { model: 'anthropic/claude-sonnet-4-5' } as never }],
] as const) {
  test(`when ${label}, sign-out fails, removes nothing and names \`opencode auth logout\``, async () => {
    const harness = await loggedIn(scenario);
    try {
      const result = await signOut(harness);
      assert.equal(result.status, 'failed');
      assert.equal(result.error?.code, 'opencode_sign_out_integration_undetermined');
      assert.match(result.error?.message ?? '', /opencode auth logout/u);
      assert.deepEqual(removals(harness), []);
    } finally {
      await harness.dispose();
    }
  });
}

test('a removal OpenCode did not confirm is accepted, and signing out again finishes that integration though the default model changed', async () => {
  const harness = await loggedIn({ credentialRemovalFailures: 1 });
  try {
    assert.deepEqual(await signOut(harness), { status: 'accepted' });
    changeDefaultModel(harness, 'anthropic');
    assert.deepEqual(await signOut(harness), { status: 'completed' });
    assert.deepEqual(removals(harness),
      ['/api/credential/cred_openai_key', '/api/credential/cred_openai_key'], 'the refused removal is retried');
    const { checkedAt: _checkedAt, ...state } = await harness.instance.authenticationState!.read();
    assert.deepEqual(state, { status: 'authenticated', method: 'harness_login', accountLabel: 'Anthropic' }, 'the Anthropic login stays');
    assert.deepEqual(await signOut(harness), { status: 'completed' });
    assert.deepEqual(removals(harness).filter((path) => path.includes('anthropic')), ['/api/credential/cred_anthropic'],
      'a fresh sign-out, after the settled one, follows the default model OpenCode reports now');
  } finally {
    await harness.dispose();
  }
});

test('the integration\'s accounts are found however many accounts of other integrations OpenCode lists first', async () => {
  const crowded = Array.from({ length: 64 }, (_, index) => ({ type: 'credential', id: `cred_anthropic_${index}`, label: 'Anthropic', method: 'key' }));
  const listed = integrations();
  const harness = await loggedIn({ integrations: { ...listed,
    data: listed.data.map((entry: { id: string }) => (entry.id === 'anthropic' ? { ...entry, connections: crowded } : entry)) } });
  try {
    assert.deepEqual(await signOut(harness), { status: 'completed' });
    assert.deepEqual(removals(harness), ['/api/credential/cred_openai_key']);
  } finally {
    await harness.dispose();
  }
});

test('an instance authenticated with providerEnv offers no sign-out: its key belongs to the application', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations() });
  try {
    const port = harness.instance.adapter.authentication;
    assert.equal(port.kind === 'supported' ? port.signOut : undefined, undefined);
  } finally {
    await harness.dispose();
  }
});

for (const hold of ['the removal', 'the read after it'] as const) {
  test(`Cursor 42 C: a sign-out is in disposal's ledger: disposal asked while OpenCode has yet to answer ${hold} waits for it, and ends only `
    + 'after the sign-out', { timeout: 30_000 }, async () => {
    const nativeFetch = globalThis.fetch;
    const [entered, held] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const removals: (number | string)[] = [];
    let holding = true;
    const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers } as never, {
      driverConfiguration: { credentials: 'harness-login' }, options: { limits: { serverStartTimeoutMs: 2_000, disposeTimeoutMs: 1_500 },
        async fetch(url: string | URL | Request, init?: RequestInit) {
          const removal = init?.method === 'DELETE' && new URL(String(url)).pathname.startsWith('/api/credential/');
          if (holding && (hold === 'the removal' ? removal : removals.length > 0 && init?.method !== 'DELETE')) {
            holding = false;
            entered.resolve();
            await held.promise;
          }
          if (!removal) return nativeFetch(url, init);
          // Sent once OpenCode may answer it: the server the removal keeps is still there.
          return nativeFetch(url, init).then((response) => { removals.push(response.status); return response; },
            (error: unknown) => { removals.push('unanswered'); throw error; });
        } } } as never);
    try {
      const order: string[] = [];
      const signingOut = Promise.resolve(signOut(harness)).then(() => order.push('signed out'), () => order.push('signed out'));
      await entered.promise;
      const disposal = Promise.resolve(harness.instance.dispose()).then(() => order.push('disposed'), () => order.push('disposed'));
      const during = await Promise.race([disposal, signingOut, delay(400, 'pending')]);
      held.resolve();
      await Promise.all([signingOut, disposal]);
      // The sign-out's own outcome is OpenCode's (`accepted` if disposal stopped its server before it read the accounts again).
      // A removal keeps its server, so disposal waits for it; a read does not, so disposal stops the server under it and
      // the sign-out ends first. Disposal never ends before the sign-out.
      assert.deepEqual({ during: hold === 'the removal' ? during : 'pending', order,
        answered: removals.length > 0 && removals.every((status) => typeof status === 'number' && status < 300) },
      { during: 'pending', order: ['signed out', 'disposed'], answered: true }, JSON.stringify(removals));
    } finally {
      held.resolve();
      await harness.dispose().catch(() => undefined);
    }
  });
}

test('a saved account without a method refuses an unbound sign-out before any deletion', async (t) => {
  const listed = integrations();
  listed.data.find((entry: { id: string }) => entry.id === 'openai').connections[0].method = undefined;
  const harness = await loggedIn({ integrations: listed });
  t.after(harness.dispose);
  const result = await signOut(harness);
  assert.deepEqual([result.status, result.error?.code], ['failed', 'opencode_sign_out_account_ambiguous']);
  assert.deepEqual(removals(harness), []);
});

test('multiple accounts with no selected credential refuse sign-out before any deletion', async () => {
  const listed = integrations();
  listed.data.find((entry: { id: string }) => entry.id === 'openai').connections.push({
    type: 'credential', id: 'cred_openai_oauth', label: 'OpenAI', method: 'oauth',
  });
  const harness = await loggedIn({ integrations: listed });
  try {
    assert.equal((await harness.instance.authenticationState!.read()).status, 'unknown');
    const result = await signOut(harness);
    assert.deepEqual([result.status, result.error?.code], ['failed', 'opencode_sign_out_account_ambiguous']);
    assert.match(result.error?.message ?? '', /opencode auth logout/u);
    assert.deepEqual(removals(harness), []);
  } finally {
    await harness.dispose();
  }
});

test('login binds state and repeated sign-out to the new credential despite an older account and a different model', async () => {
  const harness = await loggedIn({ defaultModel: { id: 'model', providerID: 'anthropic' },
    oauth: { 'openai:chatgpt-browser': { polls: 0, outcome: 'complete' } } });
  try {
    const port = harness.instance.adapter.authentication;
    assert.ok(port.kind === 'supported');
    const statuses: string[] = [];
    for await (const output of port.start({ attemptId: 'login:choose', flow: 'browser', methodId: 'openai:chatgpt-browser' })) {
      if (output.kind === 'authentication') statuses.push(output.progress.status);
    }
    assert.deepEqual(statuses, ['awaiting_user', 'completed']);
    assert.equal((await harness.instance.authenticationState!.read()).accountLabel, 'OpenAI');
    assert.deepEqual(await signOut(harness), { status: 'completed' });
    assert.deepEqual(await signOut(harness), { status: 'completed' });
    assert.deepEqual(removals(harness), ['/api/credential/cred_scripted0004']);
    assert.equal((await harness.instance.authenticationState!.read()).accountLabel, undefined);
  } finally {
    await harness.dispose();
  }
});

test('a blocked retry settles when the original id disappears and leaves a replacement on the same integration alone', async () => {
  const harness = await loggedIn({ credentialRemovalFailures: 1 });
  try {
    assert.deepEqual(await signOut(harness), { status: 'accepted' });
    const path = join(harness.root, 'bin', 'opencode-peer', 'accounts.json');
    const store = JSON.parse(readFileSync(path, 'utf8'));
    const account = store.integrations.data.find((entry: { id: string }) => entry.id === 'openai').connections[0];
    account.method = 'oauth';
    writeFileSync(path, JSON.stringify(store));
    assert.deepEqual(await signOut(harness), { status: 'accepted' });
    account.id = 'cred_replacement';
    writeFileSync(path, JSON.stringify(store));
    assert.deepEqual(await signOut(harness), { status: 'completed' });
    assert.deepEqual(removals(harness), ['/api/credential/cred_openai_key']);
  } finally {
    await harness.dispose();
  }
});

async function savedPluginLogin(t: TestContext, saved: 'savingOnCancel' | 'sweptOnCancel') {
  const other = { id: 'other', name: 'Default', methods: [],
    connections: [{ type: 'credential', id: 'cred_other', label: 'Other account', method: 'key' }] };
  const older = Array.from({ length: saved === 'savingOnCancel' ? 0 : 64 }, (_, index) =>
    ({ type: 'credential', id: `cred_old_${index}`, label: 'Previous account', method: 'oauth' }));
  const corp = { id: 'corp', name: 'Company', methods: [{ type: 'oauth', id: 'work', label: 'Work' }], connections: older };
  const harness = await loggedIn({ integrations: { data: [other, corp] }, defaultModel: { id: 'model', providerID: 'other' },
    providers: { data: [{ id: 'other', name: 'Default', integrationID: 'other' }] },
    oauth: { 'corp:work': { polls: 10_000, outcome: 'pending', [saved]: true } } });
  t.after(harness.dispose);
  const port = harness.instance.adapter.authentication;
  assert.ok(port.kind === 'supported');
  const attemptId = 'login:cancel-save';
  const login = port.start({ attemptId, flow: 'browser', methodId: 'corp:work' })[Symbol.asyncIterator]();
  const first = await login.next();
  assert.ok(!first.done && first.value.kind === 'authentication' && first.value.progress.status === 'awaiting_user');
  assert.equal((await port.cancel({ attemptId })).status, 'completed');
  return { harness, login };
}

for (const saved of ['savingOnCancel', 'sweptOnCancel'] as const) {
  test(`a completed cancel (${saved}) binds the saved plugin account even when its reader immediately returns`, async (t) => {
    const { harness, login } = await savedPluginLogin(t, saved);
    await login.return?.();
    if (saved === 'sweptOnCancel') assert.equal((await harness.instance.authenticationState!.read()).accountLabel, 'Company');
    assert.deepEqual(await signOut(harness), { status: 'completed' });
    assert.deepEqual(removals(harness), [saved === 'sweptOnCancel' ? '/api/credential/cred_scripted0066' : '/api/credential/cred_scripted0002']);
  });
}

test('resuming a completed login after sign-out delivers its receipt without restoring the account', async (t) => {
  const { harness, login } = await savedPluginLogin(t, 'savingOnCancel');
  assert.deepEqual(await signOut(harness), { status: 'completed' });
  const state = harness.instance.authenticationState!;
  assert.equal((await state.read()).status, 'unknown');
  const before = harness.requests().length;
  const receipt = await login.next();
  assert.ok(!receipt.done && receipt.value.kind === 'authentication' && receipt.value.progress.status === 'completed');
  assert.equal(receipt.value.progress.accountLabel, 'Company');
  assert.ok(harness.requests().slice(before).some((entry) => entry.path === '/api/credential'), 'the receipt still learns saved credentials for masking');
  assert.equal((await login.next()).done, true);
  assert.equal((await state.read()).status, 'unknown');
});

test('a session catalog read begun before sign-out stays local when it finishes after a fresh probe', { timeout: 30_000 }, async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let first = true;
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers,
    modelChanges: [{ models: [{ id: 'fresh', providerID: 'openai' }] }] }, {
    driverConfiguration: { credentials: 'harness-login' },
    options: {
      async fetch(url, init) {
        const response = await globalThis.fetch(url, init);
        if (first && new URL(String(url)).pathname === '/api/model') {
          first = false;
          entered.resolve();
          await release.promise;
        }
        return response;
      },
    },
  });
  const opening = harness.createSession();
  try {
    await Promise.race([entered.promise, opening]);
    assert.equal(first, false, 'the session requested the model list before sign-out');
    assert.deepEqual(await signOut(harness), { status: 'completed' });
    harness.armModelChange();
    const catalog = harness.instance.configuration!;
    const fresh = await catalog.listConfiguration();
    const model = fresh.fields.find((field) => field.key === 'model');
    assert.ok(model?.fieldKind === 'single_select' && model.options.some((option) => option.optionId === 'openai/fresh'));
    release.resolve();
    const session = await opening;
    assert.ok(session.configuration.kind === 'selectable');
    const local = (await session.configuration.listConfiguration()).fields.find((field) => field.key === 'model');
    assert.ok(local?.fieldKind === 'single_select' && local.options.some((option) => option.optionId === 'openai/gpt-6-luna'));
    assert.deepEqual(await catalog.listConfiguration(), fresh);
  } finally {
    release.resolve();
    await opening.catch(() => undefined);
    await harness.dispose();
  }
});
