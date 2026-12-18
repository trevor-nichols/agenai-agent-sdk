// ------------------------------------------------------------------------------------------------
//                readiness.test.ts - Installed versions and sign-in as readiness (B2, D20, D32)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createClaudeCodeProviderDriver, type ClaudeCodeDiagnostic, type ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import { CLAUDE_CODE_FIXTURE_RELEASE, createScriptedClaudeSdk, loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { openTestSession, temporaryDirectory, writeProbeClaude } from './support/harness.js';
import { TEST_CREDENTIALS } from './support/testRoute.js';

const NEWER = 'harness_version_newer_than_recorded';
const UNKNOWN = 'harness_version_unknown';

async function readiness(t: Parameters<typeof temporaryDirectory>[0], input: {
  readonly status?: 'loggedOut' | 'apiKey' | 'subscription';
  readonly claudeVersion?: string;
  readonly statusJson?: Readonly<Record<string, unknown>>;
  readonly sdkVersion?: string;
  readonly options?: Partial<ClaudeCodeProviderOptions>;
  /** JSON files under the instance's HOME, by relative path. */
  readonly files?: Readonly<Record<string, unknown>>;
}) {
  const directory = await temporaryDirectory(t);
  for (const [path, value] of Object.entries(input.files ?? {})) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), JSON.stringify(value));
  }
  const diagnostics: ClaudeCodeDiagnostic[] = [];
  const executable = await writeProbeClaude(directory, input.status);
  if (input.claudeVersion) await writeFile(join(directory, 'version.txt'), `${input.claudeVersion} (Claude Code)\n`);
  if (input.statusJson) await writeFile(join(directory, 'status.txt'), JSON.stringify(input.statusJson));
  const sdk = createScriptedClaudeSdk([loadClaudeCodeFixture('questions')], input.sdkVersion ? { version: input.sdkVersion } : {});
  const driver = createClaudeCodeProviderDriver({
    sdk: async () => sdk, pathToClaudeCodeExecutable: executable, env: { PATH: '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude') },
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), ...input.options,
  });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-readiness'), driverConfiguration: {} };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  t.after(() => registry.dispose());
  const instance = registry.requireInstance(definition.instanceId);
  const result = await instance.checkReadiness();
  const data = result.diagnostics.data as Record<string, unknown> & {
    authentication: Record<string, unknown>;
    compatibilityAdvisory?: { code: string };
    sdkCompatibilityAdvisory?: { code: string };
  };
  return { instance, result, diagnostics, data, sdk, directory, executable };
}

/** The scripted SDK replays a public sample and records the executable selected for the session. */
async function launch(t: Parameters<typeof readiness>[0], claudeVersion: string, sdkVersion: string) {
  const { result, data, instance, sdk, directory, executable } = await readiness(t, { claudeVersion, sdkVersion });
  assert.equal(result.status, 'ready');
  assert.equal(result.version, claudeVersion);
  assert.equal(data.sdkVersion, sdkVersion);
  const { session } = await openTestSession(instance, directory);
  await session.close({ reason: 'shutdown' });
  assert.deepEqual(sdk.received.options.map((options) => options.pathToClaudeCodeExecutable), [executable]);
  return [data.compatibilityAdvisory?.code, data.sdkCompatibilityAdvisory?.code];
}

test('a Claude Code and SDK newer than recorded run with advisories and are never refused', async (t) => {
  assert.deepEqual(await launch(t, '2.1.352', '0.3.328'), [NEWER, undefined]);
  assert.deepEqual(await launch(t, '2.1.328', '0.3.352'), [undefined, NEWER]);
  assert.deepEqual(await launch(t, '2.1.352', '0.3.352'), [NEWER, NEWER]);
  assert.deepEqual(await launch(t, '3.0.0', '0.9.0'), [NEWER, NEWER]);
});

test('an unknown SDK version advises without blocking a session', async (t) => {
  assert.deepEqual(await launch(t, '2.1.351', 'development'), [undefined, UNKNOWN]);
});

test('a failed Claude Code version probe reports an unusable executable', async (t) => {
  // A failing process can still print a plausible version. Its stdout must not make the configured binary ready.
  const pathToClaudeCodeExecutable = join(await temporaryDirectory(t), 'claude');
  await writeFile(pathToClaudeCodeExecutable, `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "2.1.351 (Claude Code)"
  exit 1
fi
exec "$HOME/claude" "$@"
`, { mode: 0o755 });
  const { result, data, diagnostics } = await readiness(t, { sdkVersion: '0.3.352', options: { pathToClaudeCodeExecutable } });
  assert.equal(result.status, 'missing_executable');
  assert.equal(result.reason?.code, 'claude_code_executable_unusable');
  assert.equal(result.version, undefined);
  assert.equal(data.authentication.state, 'authenticated');
  assert.deepEqual(data.executable, { source: 'configured' });
  assert.equal(data.compatibilityAdvisory?.code, UNKNOWN);
  assert.equal(data.sdkCompatibilityAdvisory?.code, NEWER);
  assert.ok(diagnostics.some(({ reasonCode }) => reasonCode === 'claude_code_version_probe_failed'));
});

test('a plugin option the provider cannot trace, in a stdio server\'s env, makes readiness report protection incomplete', async (t) => {
  // The API-key route: on the sign-in route Claude's macOS keychain is untraced as well (tests/keychain.test.ts).
  const options = { credentials: TEST_CREDENTIALS };
  assert.equal((await readiness(t, { options })).data.outputProtection, undefined, 'nothing known untraced: no claim either way');
  const { data, diagnostics } = await readiness(t, { options, files: { '.claude/plugins/cache/example/vault/1.0.0/.claude-plugin/plugin.json': { name: 'vault',
    userConfig: { bot_token: { type: 'string', title: 'Bot token', description: 'The bot token', sensitive: true } },
    mcpServers: { vault: { command: '/bin/vault-mcp', env: { BOT_TOKEN: '${user_config.bot_token}' } } } } } });
  // Claude keeps the value in the system's secure store and never reports a stdio env, so the provider cannot learn it.
  assert.deepEqual(data.outputProtection, { status: 'incomplete', reasonCode: 'claude_code_configuration_untraced', reasonCodes: ['claude_code_configuration_untraced'] });
  assert.equal(diagnostics.filter(({ reasonCode }) => reasonCode === 'claude_code_configuration_untraced').length, 1);
});

test('an option in a stdio server\'s env is untraced before Claude reports, sensitive or not: readiness says so with no keychain in play', async (t) => {
  // A plain option: nothing is in Claude's keychain, which macOS reports untraced on its own, so only the env position decides.
  const options = { credentials: TEST_CREDENTIALS };
  const { data } = await readiness(t, { options, files: { '.claude/plugins/cache/example/region/1.0.0/.claude-plugin/plugin.json': { name: 'region',
    userConfig: { region: { type: 'string', title: 'Region', description: 'The region' } },
    mcpServers: { region: { command: '/bin/region-mcp', env: { REGION: '${user_config.region}' } } } } } });
  assert.deepEqual(data.outputProtection, { status: 'incomplete', reasonCode: 'claude_code_configuration_untraced', reasonCodes: ['claude_code_configuration_untraced'] });
  const { data: plain } = await readiness(t, { options, files: { '.claude/plugins/cache/example/region/1.0.0/.claude-plugin/plugin.json': { name: 'region',
    userConfig: { region: { type: 'string', title: 'Region', description: 'The region' } }, mcpServers: { region: { command: '/bin/region-mcp' } } } } });
  assert.equal(plain.outputProtection, undefined, 'the same plugin with no option in an env claims nothing');
});

test('the recorded releases need no advisory', async (t) => {
  assert.equal(CLAUDE_CODE_FIXTURE_RELEASE, 'claude-code-2.1.328');
  const { result, data } = await readiness(t, {});
  assert.equal(result.status, 'ready');
  assert.equal(result.version, '2.1.328');
  assert.equal(data.sdkVersion, '0.3.328');
  assert.equal(data.compatibilityAdvisory, undefined);
  assert.equal(data.sdkCompatibilityAdvisory, undefined);
  assert.deepEqual(await launch(t, '2.1.328', '0.3.351'), [undefined, undefined]);
  assert.deepEqual(await launch(t, '2.1.351', '0.3.328'), [undefined, undefined]);
  assert.deepEqual(await launch(t, '2.1.351', '0.3.351'), [undefined, undefined]);
});

test('the logged-in route reads Claude status: signed out needs a login, a subscription is ready with its plan', async (t) => {
  const signedOut = await readiness(t, { status: 'loggedOut' });
  assert.equal(signedOut.result.status, 'missing_credentials');
  assert.equal(signedOut.result.reason?.code, 'claude_code_login_required');
  const subscribed = await readiness(t, { status: 'subscription' });
  assert.equal(subscribed.result.status, 'ready');
  assert.equal(subscribed.data.authentication.route, 'harness_login');
  assert.equal(typeof subscribed.data.authentication.planLabel, 'string');
});

test('the API-key route is ready whatever Claude Code is signed into', async (t) => {
  const { result, data } = await readiness(t, { status: 'loggedOut', options: { credentials: { apiKey: 'sk-ant-api03-FAKE-readiness-0000' } } });
  assert.equal(result.status, 'ready');
  assert.equal(data.authentication.route, 'api_key');
  assert.ok(!JSON.stringify(result).includes('sk-ant-api03-FAKE-readiness-0000'));
});

test('a sign-in by a method Claude does not name in its status (oauth_token) is ready, with Claude\'s method kept', async (t) => {
  const { result, data } = await readiness(t, { statusJson: { loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' } });
  assert.equal(result.status, 'ready');
  assert.equal(data.authentication.claudeAuthMethod, 'oauth_token');
});

test('login and sign-out exist on the logged-in route only: with an API key Claude\'s status reports that key', async (t) => {
  const login = await readiness(t, { status: 'loggedOut' });
  assert.equal(login.instance.capabilities.authentication.kind, 'supported');
  assert.equal(login.instance.adapter.authentication.kind, 'supported');
  const key = await readiness(t, { status: 'loggedOut', options: { credentials: { apiKey: 'sk-ant-api03-FAKE-readiness-0000' } } });
  assert.equal(key.instance.capabilities.authentication.kind, 'unsupported');
  assert.equal(key.instance.adapter.authentication.kind, 'unsupported');
  assert.ok(key.instance.authenticationState, 'the account stays readable');
});

test('a missing SDK reports claude_code_sdk_not_installed instead of a module error', async (t) => {
  const directory = await temporaryDirectory(t);
  const executable = await writeProbeClaude(directory);
  const driver = createClaudeCodeProviderDriver({
    sdk: async () => { throw Object.assign(new Error('Cannot find package'), { code: 'ERR_MODULE_NOT_FOUND' }); },
    pathToClaudeCodeExecutable: executable, env: { PATH: '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude') },
  });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-no-sdk'), driverConfiguration: {} };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  t.after(() => registry.dispose());
  const result = await registry.requireInstance(definition.instanceId).checkReadiness();
  assert.equal(result.status, 'missing_executable');
  assert.equal(result.reason?.code, 'claude_code_sdk_not_installed');
});
