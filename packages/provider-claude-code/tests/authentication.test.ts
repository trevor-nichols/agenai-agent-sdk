// ------------------------------------------------------------------------------------------------
//                authentication.test.ts - Claude Code account status, state reads and credential safety
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { claudeCodePublication, createClaudeCodeCredentialGuard } from '../src/node/credentials.js';
import type { ScriptedClaudeState } from '../src/testing/scriptedClaude.js';
import { claudeCodeDeclaredSecret } from '../src/node/credentialVariables.js';
import {
  assertEnded,
  createAuthenticationFixture,
  FAKE_CREDENTIAL,
  readProgress,
  startLogin,
} from './support/authenticationFixture.js';

const ACCOUNT_DETAILS = ['user@example.com', 'Example Org', '00000000-0000-4000-8000-0000000000aa', 'projects', '.claude', '2026-12-02'];
const withoutCheckedAt = ({ checkedAt, ...state }: { checkedAt: string } & Record<string, unknown>) => {
  assert.match(checkedAt, /^\d{4}-\d{2}-\d{2}T/u);
  return state;
};

const signedIn = (statusFields: Readonly<Record<string, unknown>>): ScriptedClaudeState =>
  ({ account: 'loggedOut', statusFields: { loggedIn: true, ...statusFields } });

const STATUS_ROWS: ReadonlyArray<Readonly<{
  name: string;
  state: ScriptedClaudeState;
  status: Record<string, string>;
  read: Record<string, string>;
}>> = [
  { name: 'signed out', state: { account: 'loggedOut' },
    status: { state: 'unauthenticated', authMethod: 'none', reasonCode: 'claude_code_login_required' }, read: { status: 'unauthenticated' } },
  { name: 'API key', state: { account: 'apiKey' },
    status: { state: 'authenticated', method: 'api_key', authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' },
    read: { status: 'authenticated', method: 'api_key' } },
  { name: 'Claude Pro subscription', state: { account: 'subscription' },
    status: { state: 'authenticated', method: 'harness_login', authMethod: 'claude.ai', planLabel: 'Claude Pro' },
    read: { status: 'authenticated', method: 'harness_login', planLabel: 'Claude Pro' } },
  { name: 'Claude Max subscription', state: { account: 'subscription', statusFields: { subscriptionType: 'max' } },
    status: { state: 'authenticated', method: 'harness_login', authMethod: 'claude.ai', planLabel: 'Claude Max' },
    read: { status: 'authenticated', method: 'harness_login', planLabel: 'Claude Max' } },
  { name: 'Teams plan alias', state: { account: 'subscription', statusFields: { subscriptionType: 'Claude for Teams' } },
    status: { state: 'authenticated', method: 'harness_login', authMethod: 'claude.ai', planLabel: 'Claude for Teams' },
    read: { status: 'authenticated', method: 'harness_login', planLabel: 'Claude for Teams' } },
  { name: 'unrecognized plan', state: { account: 'subscription', statusFields: { subscriptionType: 'fixture-plan' } },
    status: { state: 'authenticated', method: 'harness_login', authMethod: 'claude.ai' },
    read: { status: 'authenticated', method: 'harness_login' } },
  { name: 'Console login', state: { account: 'apiKey', statusFields: { apiKeySource: '/login managed key', email: 'user@example.com' } },
    status: { state: 'authenticated', method: 'harness_login', authMethod: 'api_key', apiKeySource: '/login managed key' },
    read: { status: 'authenticated', method: 'harness_login' } },
  { name: 'apiKeyHelper', state: signedIn({ authMethod: 'api_key_helper', apiKeySource: 'apiKeyHelper' }),
    status: { state: 'authenticated', method: 'external_command', authMethod: 'api_key_helper', apiKeySource: 'apiKeyHelper' },
    read: { status: 'authenticated', method: 'external_command' } },
  { name: 'API key from a helper', state: { account: 'apiKey', statusFields: { apiKeySource: 'apiKeyHelper' } },
    status: { state: 'authenticated', method: 'external_command', authMethod: 'api_key', apiKeySource: 'apiKeyHelper' },
    read: { status: 'authenticated', method: 'external_command' } },
  { name: 'Amazon Bedrock', state: signedIn({ authMethod: 'third_party', apiProvider: 'bedrock' }),
    status: { state: 'authenticated', method: 'cloud_provider', authMethod: 'third_party' },
    read: { status: 'authenticated', method: 'cloud_provider' } },
  { name: 'signed-in Cloud gateway', state: signedIn({ authMethod: 'third_party', apiProvider: 'gateway', email: 'user@example.com' }),
    status: { state: 'authenticated', method: 'harness_login', authMethod: 'third_party' },
    read: { status: 'authenticated', method: 'harness_login' } },
  { name: 'unclassified OAuth token', state: signedIn({ authMethod: 'oauth_token' }),
    status: { state: 'unknown', authMethod: 'oauth_token', reasonCode: 'claude_code_auth_method_unrecognized' },
    read: { status: 'unknown' } },
];

for (const row of STATUS_ROWS) {
  test(`a ${row.name} status maps to its safe projection and authentication state`, async (t) => {
    // A fixed clock: `checkedAt` is published, and the account details include a date.
    const fixture = await createAuthenticationFixture(t, { state: row.state, input: { now: () => new Date('2026-11-20T00:00:00.000Z') } });
    // The status is internal: its plan label is fitted text, compared as it is published.
    const statuses = claudeCodePublication<unknown>([await fixture.readStatus(), await fixture.readStatus()]);
    const read = await fixture.authenticationState.read();
    assert.deepEqual(statuses, [row.status, row.status]);
    assert.deepEqual(withoutCheckedAt(read as never), row.read);
    const published = JSON.stringify({ statuses, read });
    for (const detail of ACCOUNT_DETAILS) assert.equal(published.includes(detail), false, detail);
    assert.deepEqual(fixture.diagnostics, row.status.reasonCode === 'claude_code_auth_method_unrecognized'
      ? [{ reasonCode: 'claude_code_auth_method_unrecognized', exitCode: 0, signal: null, stderrBytes: 0, harnessLogs: fixture.harnessLogs }]
      : []);
  });
}

const FAILURES = [
  ['malformed', { reasonCode: 'claude_code_auth_status_malformed', exitCode: 0, signal: null, stderrBytes: 0 }],
  ['invalidUtf8', { reasonCode: 'claude_code_auth_status_malformed', exitCode: 0, signal: null, stderrBytes: 0 }],
  ['oversized', { reasonCode: 'claude_code_auth_status_oversized', stderrBytes: 0 }],
  ['hang', { reasonCode: 'claude_code_auth_status_timeout', exitCode: null, signal: 'SIGKILL', stderrBytes: 0 }],
  ['crash', { reasonCode: 'claude_code_auth_status_failed', exitCode: null, signal: 'SIGKILL', stderrBytes: Buffer.byteLength('scripted claude crashed\n') }],
] as const;

for (const [failure, expected] of FAILURES) {
  test(`a ${failure} status read stays unknown with one content-free diagnostic per read`, async (t) => {
    const fixture = await createAuthenticationFixture(t, {
      state: { account: 'subscription', statusFailure: failure }, input: { statusTimeoutMs: 600 },
    });
    const status = await fixture.readStatus();
    const read = await fixture.authenticationState.read();
    assert.deepEqual(status, { state: 'unknown', reasonCode: 'claude_code_login_status_unavailable' });
    assert.deepEqual(withoutCheckedAt(read as never), { status: 'unknown' });
    assert.equal(fixture.diagnostics.length, 2);
    for (const diagnostic of fixture.diagnostics) {
      assert.partialDeepStrictEqual(diagnostic, { ...expected, harnessLogs: fixture.harnessLogs });
      assert.deepEqual(Object.keys(diagnostic).sort(), ['exitCode', 'harnessLogs', 'reasonCode', 'signal', 'stderrBytes']);
    }
    assert.equal(JSON.stringify(fixture.diagnostics).includes('crashed'), false);
    assert.deepEqual((await fixture.descendants()).running, []);
  });
}

test('an aborted state read releases its caller while Claude continues until its own deadline', async (t) => {
  const { promise: settled, resolve } = Promise.withResolvers<void>();
  const fixture = await createAuthenticationFixture(t, { state: { statusFailure: 'hang' } });
  const reader = fixture.create({ statusTimeoutMs: 2_000, onDiagnostic(diagnostic) {
    fixture.diagnostics.push(diagnostic);
    if (diagnostic.reasonCode === 'claude_code_abandoned_call_settled') resolve();
  } });
  const controller = new AbortController();

  const read = reader.authenticationState.read({ signal: controller.signal });
  await fixture.waitForDescendant();
  controller.abort();
  await assert.rejects(Promise.resolve(read), { name: 'AbortError' });
  assert.equal((await fixture.descendants()).running.length, 1);
  await settled;
  assert.deepEqual(await fixture.descendants(), { started: 1, running: [] });
  assert.deepEqual(fixture.diagnostics.map(({ reasonCode }) => reasonCode), ['claude_code_auth_status_timeout', 'claude_code_abandoned_call_settled']);
  assert.partialDeepStrictEqual(fixture.diagnostics[1], { operation: 'auth_status', outcome: 'unknown' });
});

test('without a Claude executable every port fails closed without spawning', async (t) => {
  const fixture = await createAuthenticationFixture(t, { input: { commandPath: () => undefined } });
  assert.deepEqual(await fixture.readStatus(), { state: 'unknown', reasonCode: 'claude_code_executable_not_found' });
  const events = startLogin(fixture, 'missing-executable');
  assert.equal((await readProgress(events)).error?.code, 'claude_code_executable_not_found');
  await assertEnded(events);
  assert.equal((await fixture.authentication.signOut?.())?.error?.code, 'claude_code_executable_not_found');
  assert.deepEqual([await fixture.invocations(), fixture.diagnostics], [[], []]);
});

// ------------------------------------------------------------------------------------------------
//                Planted Credential
// ------------------------------------------------------------------------------------------------

async function plantedRun(t: TestContext, value: string): Promise<string> {
  const fixture = await createAuthenticationFixture(t, {
    env: { ANTHROPIC_API_KEY: FAKE_CREDENTIAL },
    state: { account: 'apiKey', statusFields: {
      apiKeySource: value, email: value, orgName: `Org ${value}`, primaryApiKey: value, subscriptionType: value,
    } },
    input: { guard: createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret(FAKE_CREDENTIAL)]), now: () => new Date('2026-11-20T00:00:00.000Z') },
  });
  const outputs: unknown[] = [await fixture.readStatus(), await fixture.authenticationState.read()];
  const events = startLogin(fixture, 'planted', { deadlineAt: '2030-01-01T00:00:00.000Z' });
  outputs.push(await readProgress(events), await fixture.authentication.cancel({ attemptId: 'planted' }), await readProgress(events));
  await assertEnded(events);
  await fixture.update({ statusFailure: 'crash' });
  outputs.push(await fixture.readStatus(), await fixture.authentication.signOut?.(), fixture.diagnostics);
  return JSON.stringify(outputs).replaceAll(fixture.root, '<root>');
}

test('a credential planted in Claude status output reaches no output, state or diagnostic', async (t) => {
  const ordinaryValue = 'Q'.repeat(FAKE_CREDENTIAL.length);
  const planted = await plantedRun(t, FAKE_CREDENTIAL);
  const ordinary = await plantedRun(t, ordinaryValue);
  assert.equal(planted.includes(FAKE_CREDENTIAL), false);
  assert.ok(ordinary.includes(`"apiKeySource":"${ordinaryValue}"`));
  assert.equal(planted, ordinary.replaceAll(ordinaryValue, '[REDACTED]'));
});

test('a login command that would carry a credential is left out of the prompt, never altered, and the login still completes', async (t) => {
  const fixture = await createAuthenticationFixture(t, {
    configDir: `config-${FAKE_CREDENTIAL}`,
    input: { guard: createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret(FAKE_CREDENTIAL)]) },
  });
  const events = startLogin(fixture, 'private-command');
  const prompt = await readProgress(events);
  assert.deepEqual([prompt.status, prompt.interaction], ['awaiting_user', undefined]);
  assert.equal(JSON.stringify(prompt).includes(FAKE_CREDENTIAL), false);
  assert.deepEqual(fixture.diagnostics.map((diagnostic) => diagnostic.reasonCode), ['claude_code_login_command_private']);
  await fixture.runInUserTerminal('/usr/bin/env', [`CLAUDE_CONFIG_DIR=${fixture.configDir}`, fixture.claude.path, 'auth', 'login', '--claudeai']);
  assert.equal((await readProgress(events)).status, 'completed');
  await assertEnded(events);
});
