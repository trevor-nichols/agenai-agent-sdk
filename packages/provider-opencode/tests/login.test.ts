// ------------------------------------------------------------------------------------------------
//                login.test.ts - OpenCode's own provider logins, listed, started, followed and cancelled (D32)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import type { AgentAuthenticationProgress, AgentProviderAuthenticationStartInput } from '@agen-ai/agent-runtime';

import { openCodeRecordingPath, type OpenCodeScriptedScenario } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, until, type OpenCodeHarness } from './support/harness.js';
import { alive } from './support/processes.js';

/** OpenCode's recorded integrations plus GitHub Copilot, whose login asks for a deployment type in OpenCode. */
function integrations() {
  const recorded = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')).integrations;
  const copilot = { id: 'github-copilot', name: 'GitHub Copilot', connections: [], methods: [{ type: 'env', names: ['GITHUB_TOKEN'] },
    { id: 'device', type: 'oauth', label: 'Login with GitHub Copilot',
      form: [{ key: 'deploymentType', title: 'Select GitHub deployment type', required: true, type: 'string', options: [{ value: 'github.com', label: 'GitHub.com' }] }] }] };
  return { ...recorded, data: [...recorded.data, copilot] };
}

/** `late` collects the operations of writes OpenCode answered after every caller left, which the provider reports. */
async function opened(scenario: Partial<OpenCodeScriptedScenario> = {}, late: unknown[] = []) {
  return createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), ...scenario }, {
    options: { limits: { loginPollIntervalMs: 20 }, onDiagnostic(entry) { if (entry.reasonCode === 'opencode_write_settled_unawaited') late.push(entry.operation); } },
    driverConfiguration: { credentials: 'harness-login' },
  });
}

function port(harness: OpenCodeHarness) {
  const authentication = harness.instance.adapter.authentication;
  assert.equal(authentication.kind, 'supported');
  if (authentication.kind !== 'supported') throw new Error('login unsupported');
  return authentication;
}

async function progressOf(harness: OpenCodeHarness, input: AgentProviderAuthenticationStartInput): Promise<readonly AgentAuthenticationProgress[]> {
  const progress: AgentAuthenticationProgress[] = [];
  for await (const output of port(harness).start(input)) if (output.kind === 'authentication') progress.push(output.progress);
  return progress;
}

const oauthRequests = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.path.includes('/connect/oauth')).map((entry) => [entry.method, entry.path]);
const launches = (harness: OpenCodeHarness) => harness.requests().filter((entry) => entry.kind === 'launch');
/** Every request OpenCode received after the last whose path holds `marker`, as `METHOD path`. */
const after = (harness: OpenCodeHarness, marker: string) => {
  const sent = harness.requests().filter((entry) => entry.kind === 'request').map((entry) => `${entry.method} ${entry.path}`);
  return sent.slice(Math.max(...sent.map((entry, index) => (entry.includes(marker) ? index : -1))) + 1);
};
/** OpenCode answers every cancel 204, so the status read after it is what confirms the attempt is gone. */
const confirmedCancel = (path: string) => [['DELETE', path], ['GET', path]];

test('listMethods returns OpenCode\'s own OAuth logins that need nothing typed into OpenCode', async () => {
  const harness = await opened();
  try {
    assert.deepEqual(await port(harness).listMethods?.(), [
      { methodId: 'openai:chatgpt-token-sharing', label: 'OpenAI: Sign in with ChatGPT', flow: 'browser' },
      { methodId: 'openai:chatgpt-browser', label: 'OpenAI: Codex browser (legacy)', flow: 'browser' },
      { methodId: 'openai:chatgpt-headless', label: 'OpenAI: Codex device code (legacy)', flow: 'device_code' },
      { methodId: 'opencode:device', label: 'OpenCode Console: OpenCode Console account', flow: 'device_code' },
    ]);
  } finally {
    await harness.dispose();
  }
});

test('a browser login reports OpenCode\'s authorization URL, completes once OpenCode lists the new account, and refreshes the catalog', async () => {
  const harness = await opened({ oauth: { 'openai:chatgpt-browser': { polls: 2, outcome: 'complete' } } });
  try {
    await harness.instance.configuration!.listConfiguration();
    const probes = launches(harness).length;
    const progress = await progressOf(harness, { attemptId: 'login:browser', flow: 'browser', methodId: 'openai:chatgpt-browser' });
    assert.deepEqual(progress.map((entry) => entry.status), ['awaiting_user', 'completed']);
    assert.deepEqual(progress[0]?.interaction, { kind: 'browser', url: 'https://auth.example.com/oauth/authorize?state=scripted' });
    assert.equal(progress[0]?.providerLoginId, 'con_scripted0001');
    assert.equal(progress[1]?.accountLabel, 'OpenAI');
    assert.ok(after(harness, '/connect/oauth').includes('GET /api/credential'), 'the saved accounts are read again once the login completed (A4)');
    const { checkedAt: _checkedAt, ...state } = await harness.instance.authenticationState!.read();
    assert.deepEqual(state, { status: 'authenticated', method: 'harness_login', accountLabel: 'OpenAI' });
    const login = launches(harness).at(-1)!;
    await until(() => !alive(login.pid as number), 'the login server to stop');
    await harness.instance.configuration!.listConfiguration();
    assert.equal(launches(harness).length, probes + 2, 'the login server, then a fresh catalog probe after the new account');
    assert.ok(!JSON.stringify(progress).includes('sk-'), 'no secret in progress');
  } finally {
    await harness.dispose();
  }
});

test('a device-code login reports OpenCode\'s verification URL and code, and cancel sends OpenCode\'s DELETE', async () => {
  const late: unknown[] = [];
  const harness = await opened({}, late);
  try {
    const iterator = port(harness).start({ attemptId: 'login:device', flow: 'device_code', methodId: 'opencode:device' })[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.ok(!first.done && first.value.kind === 'authentication');
    assert.deepEqual(first.value.progress.interaction,
      { kind: 'device_code', verificationUrl: 'https://auth.example.com/device?user_code=ABCD-EFGH', userCode: 'ABCD-EFGH' });
    assert.deepEqual(await port(harness).cancel({ attemptId: 'login:device' }), { status: 'canceled' }, 'OpenCode confirmed the cancel');
    const rest: string[] = [];
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) if (next.value.kind === 'authentication') rest.push(next.value.progress.status);
    assert.deepEqual(rest, ['canceled']);
    assert.deepEqual(oauthRequests(harness).filter(([method]) => method !== 'GET'),
      [['POST', '/api/integration/opencode/connect/oauth'], ['DELETE', '/api/integration/opencode/connect/oauth/con_scripted0001']]);
  } finally {
    await harness.dispose();
  }
  assert.deepEqual(late, [], 'the reader received the attempt\'s outcome, and nothing else reports it');
});

for (const [label, script, code] of [
  ['an attempt OpenCode reports failed', { outcome: 'failed' }, 'opencode_login_failed'],
  ['an attempt that vanished', { outcome: 'lost' }, 'opencode_login_attempt_lost'],
  ['success without a stored account', { outcome: 'complete', saveAccount: false }, 'opencode_login_unconfirmed'],
] as const) {
  test(`${label} fails the login with ${code} and no OpenCode text`, async () => {
    const harness = await opened({ oauth: { 'openai:chatgpt-browser': { polls: 1, ...script } } });
    try {
      const progress = await progressOf(harness, { attemptId: `login:${code}`, flow: 'browser', methodId: 'openai:chatgpt-browser' });
      assert.deepEqual(progress.map((entry) => [entry.status, entry.error?.code]), [['awaiting_user', undefined], ['failed', code]]);
      assert.ok(!JSON.stringify(progress).includes('sk-scripted-secret'), 'OpenCode\'s message text is not passed on');
      assert.equal((await harness.instance.authenticationState!.read()).status, 'unauthenticated');
    } finally {
      await harness.dispose();
    }
  });
}

test('a deadline already past expires the login before OpenCode is asked', async () => {
  const harness = await opened();
  try {
    const progress = await progressOf(harness, { attemptId: 'login:expired', flow: 'browser', methodId: 'openai:chatgpt-browser',
      deadlineAt: new Date(Date.now() - 1_000).toISOString() });
    assert.deepEqual(progress.map((entry) => entry.status), ['expired']);
    assert.deepEqual(oauthRequests(harness), []);
  } finally {
    await harness.dispose();
  }
});

test('a deadline that passes during the attempt cancels OpenCode\'s attempt and the login expires', async () => {
  const harness = await opened();
  try {
    const progress = await progressOf(harness, { attemptId: 'login:expiring', flow: 'browser', methodId: 'openai:chatgpt-browser',
      deadlineAt: new Date(Date.now() + 6_000).toISOString() });
    assert.deepEqual(progress.map((entry) => entry.status), ['awaiting_user', 'expired']);
    assert.deepEqual(oauthRequests(harness).slice(-2), confirmedCancel('/api/integration/openai/connect/oauth/con_scripted0001'));
  } finally {
    await harness.dispose();
  }
});

test('the caller\'s signal and the instance\'s disposal cancel OpenCode\'s attempt', async () => {
  const harness = await opened();
  try {
    const controller = new AbortController();
    const iterator = port(harness).start({ attemptId: 'login:aborted', flow: 'browser', methodId: 'openai:chatgpt-browser',
      signal: controller.signal })[Symbol.asyncIterator]();
    await iterator.next();
    controller.abort(new DOMException('The application stopped waiting.', 'AbortError'));
    await assert.rejects((async () => { for (let next = await iterator.next(); !next.done; next = await iterator.next()); })(), { name: 'AbortError' });
    await until(() => JSON.stringify(oauthRequests(harness).slice(-2))
      === JSON.stringify(confirmedCancel('/api/integration/openai/connect/oauth/con_scripted0001')), 'native cancellation confirmation');
    assert.deepEqual(oauthRequests(harness).slice(-2), confirmedCancel('/api/integration/openai/connect/oauth/con_scripted0001'));

    const second = port(harness).start({ attemptId: 'login:disposed', flow: 'device_code', methodId: 'openai:chatgpt-headless' })[Symbol.asyncIterator]();
    await second.next();
    const login = launches(harness).at(-1)!;
    await harness.instance.dispose();
    assert.deepEqual(oauthRequests(harness).filter(([method]) => method === 'DELETE').length, 2);
    await until(() => !alive(login.pid as number), 'the login server to stop');
    await second.return?.();
  } finally {
    await harness.dispose();
  }
});

test('an unknown method, a mismatched flow and a second active attempt are refused without calling OpenCode', async () => {
  const harness = await opened();
  try {
    const refusal = async (input: AgentProviderAuthenticationStartInput) => (await progressOf(harness, input)).map((entry) => [entry.status, entry.error?.code]);
    assert.deepEqual(await refusal({ attemptId: 'login:unknown', flow: 'browser', methodId: 'openai:no-such-method' }),
      [['failed', 'opencode_login_method_unavailable']]);
    assert.deepEqual(await refusal({ attemptId: 'login:mismatch', flow: 'device_code', methodId: 'openai:chatgpt-browser' }),
      [['failed', 'opencode_login_method_unavailable']]);
    assert.deepEqual(await refusal({ attemptId: 'login:ambiguous', flow: 'browser' }), [['failed', 'opencode_login_method_unavailable']],
      'two browser logins exist, so one must be chosen');
    assert.deepEqual(oauthRequests(harness), []);
    const active = port(harness).start({ attemptId: 'login:active', flow: 'browser', methodId: 'openai:chatgpt-browser' })[Symbol.asyncIterator]();
    await active.next();
    assert.deepEqual(await refusal({ attemptId: 'login:second', flow: 'browser', methodId: 'openai:chatgpt-token-sharing' }),
      [['failed', 'opencode_login_in_progress']]);
    assert.deepEqual(oauthRequests(harness).filter(([method]) => method === 'POST').length, 1);
    await port(harness).cancel({ attemptId: 'login:active' });
    await active.return?.();
    assert.deepEqual(await refusal({ attemptId: 'login:active', flow: 'browser', methodId: 'openai:chatgpt-browser' }),
      [['failed', 'opencode_login_attempt_reused']]);
  } finally {
    await harness.dispose();
  }
});

test('on an attached server the login runs there, nothing is spawned, and the server keeps answering', async () => {
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(),
    oauth: { 'openai:chatgpt-token-sharing': { polls: 1, outcome: 'complete' } } }, { options: { limits: { loginPollIntervalMs: 20 } } });
  try {
    const authentication = harness.instance.adapter.authentication;
    assert.ok(authentication.kind === 'supported');
    const progress: AgentAuthenticationProgress[] = [];
    for await (const output of authentication.start({ attemptId: 'login:attached', flow: 'browser', methodId: 'openai:chatgpt-token-sharing' })) {
      if (output.kind === 'authentication') progress.push(output.progress);
    }
    assert.deepEqual(progress.map((entry) => entry.status), ['awaiting_user', 'completed']);
    assert.deepEqual(harness.requests().filter((entry) => entry.kind === 'launch').map((entry) => entry.pid), [harness.server().pid],
      'the only OpenCode is the one the application started');
    assert.equal((await fetch(`${harness.server().url}/api/info`)).status, 200);
  } finally {
    await harness.dispose();
  }
});
