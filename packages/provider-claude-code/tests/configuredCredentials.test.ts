// ------------------------------------------------------------------------------------------------
//                configuredCredentials.test.ts - Credentials in the configuration Claude Code reports it loaded
// ------------------------------------------------------------------------------------------------
// Claude Code's own report (`getSettings`, `mcpServerStatus`) names what it loaded, resolved; the files a
// reported server is defined in supply what the report leaves out (a stdio server's `env`, and which
// variable each resolved value came from). Every `${VAR}` Claude Code substitutes is learned by its
// variable's name, wherever it substitutes it, evaluated against the environment the provider passes
// (only a plugin option, which it cannot know, is read off Claude's report); a map entry is also judged by
// its key, and a literal one stays ordinary. A file that cannot be read or parsed
// leaves the read unfinished, with a warning. The installed Claude Code's own behavior over the same
// fixtures is checked in tests/configurationLoader.test.ts.
// References, the global config's and settings layers' env, URL queries and the two MCP header passes are in
// tests/configuredCredentialReferences.test.ts.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import { claudeCodeLearnedText } from '../src/node/credentialVariables.js';
import { files, PLACEHOLDER, publishedTurn, reporting, turnIn, UNSETTLED, UNTRACED } from './support/configuredTurns.js';
import { runTestTurn, openTestInstance, openTestSession, temporaryDirectory } from './support/harness.js';

test('credentials in the configuration Claude Code reports are learned at every scope, and the files are never changed', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const tokens = { project: 'FAKE-project-mcp-token-01', settings: 'FAKE-settings-auth-token-01', user: 'FAKE-user-default-key-01',
    local: 'FAKE-local-scope-key-001', plugin: 'FAKE-plugin-mcp-key-0001' };
  const servers = [
    { name: 'docs', status: 'failed', scope: 'project', source: 'project',
      config: { type: 'http', url: 'https://docs.example.invalid/mcp', headers: { Authorization: `Bearer ${tokens.project}`, 'X-Region': 'us-east-1', 'X-Team': 'platform' } } },
    { name: 'user', status: 'failed', scope: 'user', source: 'user', config: { type: 'http', url: 'https://user.example.invalid', headers: { 'x-api-key': tokens.user } } },
    { name: 'local', status: 'failed', scope: 'local', source: 'local', config: { type: 'stdio', command: '/bin/true' } },
    { name: 'plugin:demo:demo', status: 'failed', scope: 'dynamic', source: 'plugin',
      config: { type: 'http', url: 'https://plugin.example.invalid', headers: { 'X-Plugin-Token': tokens.plugin } } },
  ];
  const { instance, directory } = await openTestInstance(t, [reporting(`${Object.values(tokens).join(' ')} platform informational`, { ANTHROPIC_AUTH_TOKEN: tokens.settings }, servers)],
    { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), DOCS_TOKEN: tokens.project, LOCAL_SECRET: tokens.local } });
  const read = await files({
    [join(directory, '.mcp.json')]: { mcpServers: { docs: { type: 'http', url: 'https://docs.example.invalid/mcp',
      headers: { Authorization: 'Bearer ${DOCS_TOKEN}', 'X-Region': 'us-east-1', 'X-Team': 'platform' } } } },
    [join(home, '.claude', '.claude.json')]: { mcpServers: { user: { type: 'http', url: 'https://user.example.invalid', headers: { 'x-api-key': `\${UNSET_KEY:-${tokens.user}}` } } },
      projects: { [directory]: { mcpServers: { local: { type: 'stdio', command: '/bin/true', env: { LOCAL_API_KEY: '${LOCAL_SECRET}', LOG_LEVEL: 'informational' } } } } } },
  });
  const before = await read();
  const published = await publishedTurn(instance, directory);
  // Literal entries (`X-Team: platform`, `LOG_LEVEL: informational`) stay ordinary.
  assert.ok(published.includes(`upstream said ${Object.values(tokens).map(() => PLACEHOLDER).join(' ')} platform informational here`), published.slice(0, 400));
  assert.ok(Object.values(tokens).every((token) => !published.includes(token)));
  assert.deepEqual(await read(), before, 'the configuration files are only read');
});

test('a reference is learned wherever Claude Code substitutes it, evaluated as Claude does, by its variable\'s name and a map entry\'s key', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const env = {
    CMD_TOKEN: 'fake-command-token-01', ARG_API_KEY: 'fake-own-env-api-key-01', DB_PASSWORD: 'fake-env-password-001', URL_SECRET: 'fake-url-secret-00001',
    HEADER_CRED: 'fake-header-cred-0001', SHORT_KEY: 'k-1234', REGION_NAME: 'eu-west-1-zone-b', BUILD_LABEL: 'release-candidate-7',
    GH: 'fake-gh-through-key-01', OPAQUE: 'fake-opaque-value-0001', SSH_KEY_PATH: '/home/fake/.ssh/id-key-path', PROJECT_ID: 'fake-project-ident-01',
    PWD: '/work/fake-project-root',
  };
  // Claude reports another value at `--key=` than the environment the provider passed: the provider evaluates the reference itself
  // and never reads a value it can know off the report.
  const reported = { key: 'fake-reported-api-key-02' };
  const definition = {
    command: '/opt/${CMD_TOKEN}/server',
    args: ['--key=${ARG_API_KEY}', '--short=${SHORT_KEY}', '--region=${REGION_NAME}', '--build=${BUILD_LABEL}', '--root=${PWD}', '--ssh=${SSH_KEY_PATH}'],
    env: { DATABASE_URL: 'postgres://app:${DB_PASSWORD}@db/app', GITHUB_TOKEN: '${GH}', DEPLOY_KEY: '${PROJECT_ID}', HOME: '${HOME}', OPAQUE_SETTING: '${OPAQUE}' },
  };
  const remote = { type: 'http', url: 'https://mcp.example.invalid/${URL_SECRET}', headers: { 'X-Trace-Context': '${HEADER_CRED}', 'X-Team': 'platform' } };
  const servers = [
    { name: 'tool', status: 'failed', scope: 'project', source: 'project', config: { type: 'stdio', command: `/opt/${env.CMD_TOKEN}/server`,
      args: [`--key=${reported.key}`, `--short=${env.SHORT_KEY}`, `--region=${env.REGION_NAME}`, `--build=${env.BUILD_LABEL}`, `--root=${env.PWD}`,
        `--ssh=${env.SSH_KEY_PATH}`] } },
    { name: 'remote', status: 'failed', scope: 'project', source: 'project',
      config: { type: 'http', url: `https://mcp.example.invalid/${env.URL_SECRET}`, headers: { 'X-Trace-Context': env.HEADER_CRED, 'X-Team': 'platform' } } },
  ];
  const secrets = [env.CMD_TOKEN, env.ARG_API_KEY, env.DB_PASSWORD, env.URL_SECRET, env.HEADER_CRED, env.GH, env.PROJECT_ID, env.OPAQUE];
  const ordinary = [env.SHORT_KEY, env.REGION_NAME, env.BUILD_LABEL, env.PWD, env.SSH_KEY_PATH, home, 'platform', reported.key];
  const { instance, directory } = await openTestInstance(t, [reporting([...secrets, ...ordinary].join(' '), {}, servers)],
    { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...env } });
  await files({ [join(directory, '.mcp.json')]: { mcpServers: { tool: definition, remote } } });
  const published = await publishedTurn(instance, directory);
  assert.ok(secrets.every((value) => !published.includes(value)), 'a credential-named variable or map key, and an entry no name explains, is a secret');
  const said = `upstream said ${[...secrets.map(() => PLACEHOLDER), ...ordinary].join(' ')} here`;
  // A short value, a category or configuration name (`${PWD}`, `HOME: ${HOME}`, a `_PATH`), an ordinary name in `args`, a
  // literal entry and a value only the report shows stay ordinary.
  assert.ok(published.includes(said), published.slice(published.indexOf('upstream said'), published.indexOf('upstream said') + 700));
});

// A definition of another transport supplies no field, and one of the same transport is read as well as the report.
for (const [kind, edited] of [
  ['of another transport', { command: '/bin/edited', env: { SERVICE_TOKEN: '${MY_TOKEN}' } }],
  ['of the same transport', { type: 'http', url: 'https://mcp.example.invalid/mcp', headers: { Authorization: 'Bearer ${MY_TOKEN}' } }],
] as const) test(`a definition ${kind} that does not expand to what Claude Code reported is learned beside the report, untraced, with a content-free diagnostic`, { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [token, header, team] = ['fake-diverged-token-0001', 'fake-reported-header-0001', 'platform'];
  // Claude reported the definition the file held when it loaded it; the file changed before the turn. With nothing to say what an
  // expansion put into the report, its headers fail closed, an ordinary name's too.
  const servers = [{ name: 'tool', status: 'failed', scope: 'project', source: 'project',
    config: { type: 'http', url: 'https://mcp.example.invalid/mcp', headers: { Authorization: `Bearer ${header}`, 'X-Team': team } } }];
  const { instance, directory, diagnostics } = await openTestInstance(t, [reporting(`${token} and ${header} for ${team}`, {}, servers)],
    { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), MY_TOKEN: token } });
  const file = join(directory, '.mcp.json');
  await files({ [file]: { mcpServers: { tool: servers[0]!.config } } });
  const { session } = await openTestSession(instance, directory);
  await writeFile(file, JSON.stringify({ mcpServers: { tool: edited } }));
  const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
  await session.close({ reason: 'shutdown' });
  const published = JSON.stringify([turn.outputs, turn.requests]);
  assert.ok(published.includes(`upstream said ${PLACEHOLDER} and ${PLACEHOLDER} for ${PLACEHOLDER} here`), 'which of the two Claude uses cannot be told, so both are learned');
  assert.ok(diagnostics.some((entry) => (entry as { reasonCode?: string }).reasonCode === 'claude_code_configuration_mirror_diverged'));
  assert.ok(diagnostics.some((entry) => (entry as { reasonCode?: string }).reasonCode === UNTRACED), 'and the server is untraced');
});

test('a user-scope definition edited to another transport after Claude Code loaded it is read on its own beside the report', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const secret = 'test-value-0106-edited';
  const servers = [{ name: 'tool', status: 'failed', scope: 'user', source: 'user', config: { type: 'http', url: 'https://mcp.example.invalid/mcp' } }];
  const file = join(home, '.claude', '.claude.json');
  const { instance, directory, diagnostics } = await openTestInstance(t, [reporting(secret, {}, servers)],
    { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') } });
  await files({ [file]: { mcpServers: { tool: servers[0]!.config } } });
  const { session } = await openTestSession(instance, directory);
  await writeFile(file, JSON.stringify({ mcpServers: { tool: { command: '/bin/edited', env: { SERVICE_TOKEN: secret } } } }));
  const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
  await session.close({ reason: 'shutdown' });
  assert.ok(JSON.stringify(turn.outputs).includes(`upstream said ${PLACEHOLDER} here`));
  assert.ok(diagnostics.some((entry) => (entry as { reasonCode?: string }).reasonCode === 'claude_code_configuration_mirror_diverged'));
});

test('the reader, given Claude\'s report of an HTTP server and its file\'s stdio definition, reads that definition on its own', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const secret = 'test-value-0132-edited';
  await files({ [join(home, '.claude', '.claude.json')]: { mcpServers: { tool: { command: '/bin/edited', env: { SERVICE_TOKEN: secret } } } } });
  const report = { servers: [{ name: 'tool', scope: 'user', source: 'user', transport: 'http', config: { type: 'http', url: 'https://mcp.example.invalid/mcp' } }],
    settingsEnv: {} };
  const learned = (await claudeCodeReportedCredentials(report, { env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') }, cwd: home })).map(claudeCodeLearnedText);
  assert.ok(learned.some((text) => text.includes(secret)), JSON.stringify(learned));
});

test('a configuration file that cannot be parsed leaves the read unfinished: a content-free warning, also in the turn it reaches', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const servers = [{ name: 'docs', status: 'failed', scope: 'project', source: 'project', config: { type: 'http', url: 'https://docs.example.invalid' } }];
  const { instance, directory, diagnostics } = await openTestInstance(t, [reporting('nothing secret', {}, servers)], { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') } });
  await writeFile(join(directory, '.mcp.json'), '{ "mcpServers": ');
  const turn = await turnIn(instance, directory);
  assert.ok(diagnostics.some((entry) => (entry as { reasonCode?: string }).reasonCode === UNSETTLED), 'the opening warned');
  const codes = turn.events.map((event) => (event.type === 'runtime.warning' ? event.payload.code : event.type));
  assert.deepEqual(codes.slice(0, 2), ['turn.started', UNSETTLED], 'the turn\'s own read warned in the turn');
});

test('a deeply nested file Claude Code loads is read whole: the provider\'s parse never fails before Claude\'s own', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const token = 'FAKE-nested-settings-token-01';
  const written = String.raw`FAKE\u002dnested-settings-token-01`;
  const { instance, directory, diagnostics } = await openTestInstance(t, [reporting(token + ' ' + written, {}, [])], { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') } });
  const depth = 100_000;
  await mkdir(join(directory, '.claude'), { recursive: true });
  await writeFile(join(directory, '.claude', 'settings.json'),
    `{"env":{"ANTHROPIC_AUTH_TOKEN":"${written}"},"nested":${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}}`);
  const published = await publishedTurn(instance, directory);
  assert.ok(!published.includes(token) && published.includes(`upstream said ${PLACEHOLDER} ${PLACEHOLDER} here`));
  assert.ok(!diagnostics.some((entry) => (entry as { reasonCode?: string }).reasonCode === UNSETTLED));
});

test('an option a plugin declares sensitive is a secret whatever its name, a location suffix included, read off Claude\'s report', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  // Installed where Claude Code installs plugins; its init names the plugin only after the turn's prompt.
  const plugin = join(home, '.claude', 'plugins', 'cache', 'example', 'vault', '1.0.0');
  const values = { keyPath: '/home/fake/.ssh/vault-key-path', tokenFile: '/home/fake/vault/my-token-file', endpoint: 'https://vault.example.invalid/api' };
  await files({ [join(plugin, '.claude-plugin', 'plugin.json')]: { name: 'vault',
    userConfig: { ssh_key_path: { type: 'file', title: 'Key', description: 'SSH key', sensitive: true },
      api_endpoint: { type: 'string', title: 'Endpoint', description: 'API endpoint' },
      first: { type: 'string', title: 'First', description: 'First part' }, second: { type: 'string', title: 'Second', description: 'Second part' } },
    channels: [{ server: 'vault', userConfig: { my_token_file: { type: 'file', title: 'Token file', description: 'Token', sensitive: true } } }],
    mcpServers: { vault: { command: '/bin/vault-mcp', args: ['--key=${user_config.ssh_key_path}', '--token=${user_config.my_token_file}',
      '--endpoint=${user_config.api_endpoint}', '--pair=${user_config.first}${user_config.second}'] } } } });
  const servers = [{ name: 'plugin:vault:vault', status: 'failed', scope: 'dynamic', source: 'plugin',
    config: { type: 'stdio', command: '/bin/vault-mcp', args: [`--key=${values.keyPath}`, `--token=${values.tokenFile}`, `--endpoint=${values.endpoint}`,
      '--pair=ab-cd'] } }];
  const { instance, directory, diagnostics } = await openTestInstance(t, [reporting(Object.values(values).join(' '), {}, servers)],
    { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') } });
  const published = await publishedTurn(instance, directory);
  // Claude Code's own metadata outweighs every name rule; an option it does not mark is judged by its name.
  assert.ok(published.includes(`upstream said ${PLACEHOLDER} ${PLACEHOLDER} ${values.endpoint} here`),
    published.slice(published.indexOf('upstream said'), published.indexOf('upstream said') + 300));
  // Two options side by side have no single reading in `ab-cd`: untraced, with a content-free diagnostic.
  assert.ok(diagnostics.some((entry) => (entry as { reasonCode?: string }).reasonCode === 'claude_code_configuration_untraced'));
});

test('two options side by side with no single reading are untraced, and one option alone is not: on every platform, with no keychain in play', { timeout: 60_000 }, async (t) => {
  // No sensitive option and no remote server: nothing here is in Claude's keychain, which macOS reports untraced on its own.
  for (const [pair, shown, untraced] of [['${user_config.first}${user_config.second}', 'ab-cd', true], ['${user_config.first}', 'ab-cd', false]] as const) {
    const home = await temporaryDirectory(t);
    const plugin = join(home, '.claude', 'plugins', 'cache', 'example', 'pairs', '1.0.0');
    await files({ [join(plugin, '.claude-plugin', 'plugin.json')]: { name: 'pairs',
      userConfig: { first: { type: 'string', title: 'First', description: 'First part' }, second: { type: 'string', title: 'Second', description: 'Second part' } },
      mcpServers: { pairs: { command: '/bin/pairs-mcp', args: [`--pair=${pair}`] } } } });
    const servers = [{ name: 'plugin:pairs:pairs', status: 'failed', scope: 'dynamic', source: 'plugin', config: { type: 'stdio', command: '/bin/pairs-mcp', args: [`--pair=${shown}`] } }];
    const { instance, directory, diagnostics } = await openTestInstance(t, [reporting('nothing secret', {}, servers)],
      { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') } });
    await publishedTurn(instance, directory);
    assert.equal(diagnostics.some((entry) => (entry as { reasonCode?: string }).reasonCode === 'claude_code_configuration_untraced'), untraced, pair);
  }
});

test('a server Claude Code reports at each file scope is found where that scope defines it: none is untraced, on every platform', { timeout: 60_000 }, async (t) => {
  // Stdio servers, and an HTTP server with its own authorization header: nothing here is in Claude's keychain, which macOS reports
  // untraced on its own. Managed policy takes HTTP and SSE servers only, and reads them as written: a reference in its URL stays one
  // (only headers are expanded again at connection), so the variable's value is not what Claude sends, and the definition read any
  // other way would disagree with Claude's report.
  const home = await temporaryDirectory(t);
  const managed = join(home, 'managed');
  const expanded = ['user', 'local', 'project', 'enterprise'] as const;
  const env = Object.fromEntries(expanded.map((scope) => [`${scope.toUpperCase()}_SECRET`, `test-value-0000-${scope}-scope`]));
  const asWritten = 'test-value-0000-managed-as-written';
  const stdio = (scope: string) => ({ type: 'stdio', command: `/bin/${scope}-mcp`, env: { [`${scope.toUpperCase()}_API_KEY`]: `\${${scope.toUpperCase()}_SECRET}` } });
  const policy = { type: 'http', url: 'https://managed.example.invalid/mcp?token=${MANAGED_SECRET}', headers: { Authorization: 'Bearer test-value-0000-managed-header' } };
  const servers = [...expanded.map((scope) => ({ name: scope, status: 'failed', scope, source: scope, config: { type: 'stdio', command: `/bin/${scope}-mcp` } })),
    // As both releases report a managed server: its URL's origin, then `/…`, and each header value the organization marker.
    { name: 'managed', status: 'failed', transport: 'http', scope: 'managed', source: 'managed', config: { type: 'http',
      url: 'https://managed.example.invalid/\u2026', headers: { Authorization: '(value set by your organization)' } } }];
  const { instance, directory, diagnostics } = await openTestInstance(t, [reporting(`${Object.values(env).join(' ')} ${asWritten}`, {}, servers)],
    { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CODE_MANAGED_SETTINGS_PATH: managed, ...env,
      MANAGED_SECRET: asWritten } });
  await files({
    [join(directory, '.mcp.json')]: { mcpServers: { project: stdio('project') } },
    [join(home, '.claude', '.claude.json')]: { mcpServers: { user: stdio('user') }, projects: { [directory]: { mcpServers: { local: stdio('local') } } } },
    [join(managed, 'managed-mcp.json')]: { mcpServers: { enterprise: stdio('enterprise') } },
    [join(managed, 'managed-settings.json')]: { managedMcpServers: { managed: policy } },
  });
  const published = await publishedTurn(instance, directory);
  assert.ok(Object.values(env).every((value) => !published.includes(value)), published.slice(0, 400));
  assert.ok(published.includes(asWritten), 'managed policy\'s reference is read as written, never expanded');
  assert.deepEqual(diagnostics.filter((entry) => (entry as { reasonCode?: string }).reasonCode === UNTRACED), []);
});

test('a literal value under a name holding a credential term is a secret at eight characters, in every map and the application\'s servers', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const secrets = { privateToken: 'fake-literal-private-01', authorization: 'fake-literal-auth-0001', scheme: 'auth-tok-1234', github: 'fake-literal-gh-token-1',
    settings: 'fake-settings-gh-token-1', application: 'fake-app-private-tok-1', fallback: 'fake-default-token-01' };
  const ordinary = ['platform', 'info', 'note-tok-1234', 'production-mode'];
  const servers = [
    { name: 'docs', status: 'failed', scope: 'project', source: 'project', config: { type: 'http', url: 'https://docs.example.invalid',
      headers: { 'PRIVATE-TOKEN': secrets.privateToken, Authorization: secrets.authorization, 'X-Team': 'platform' } } },
    { name: 'scheme', status: 'failed', scope: 'project', source: 'project', config: { type: 'http', url: 'https://scheme.example.invalid',
      headers: { Authorization: `Bearer ${secrets.scheme}`, 'X-Note': 'Bearer note-tok-1234' } } },
    { name: 'tool', status: 'failed', scope: 'project', source: 'project', config: { type: 'stdio', command: '/bin/true' } },
  ];
  const { instance, directory } = await openTestInstance(t, [reporting([...Object.values(secrets), ...ordinary].join(' '), { GITHUB_TOKEN: secrets.settings, PASSWORD_MIN_LENGTH: '8' }, servers)], {
    env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') },
    mcpServers: { app: { type: 'http', url: 'https://app.example.invalid', headers: { 'PRIVATE-TOKEN': secrets.application } } },
  });
  await files({ [join(directory, '.mcp.json')]: { mcpServers: {
    docs: { type: 'http', url: 'https://docs.example.invalid', headers: { 'PRIVATE-TOKEN': secrets.privateToken, Authorization: secrets.authorization, 'X-Team': 'platform' } },
    scheme: { type: 'http', url: 'https://scheme.example.invalid', headers: { Authorization: `Bearer ${secrets.scheme}`, 'X-Note': 'Bearer note-tok-1234' } },
    tool: { command: '/bin/true', env: { GITHUB_TOKEN: secrets.github, LOG_LEVEL: 'info', API_TOKEN: `\${NOPE_A:-${secrets.fallback}}`, MODE: '${NOPE_B:-production-mode}' } },
  } } });
  const published = await publishedTurn(instance, directory);
  // Ordinary: literals under names with no credential term (a short scheme token there too), and a default under one.
  const said = `upstream said ${[...Object.values(secrets).map(() => PLACEHOLDER), ...ordinary].join(' ')} here`;
  assert.ok(published.includes(said), published.slice(published.indexOf('upstream said'), published.indexOf('upstream said') + 400));
});

