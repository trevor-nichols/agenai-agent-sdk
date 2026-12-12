// ------------------------------------------------------------------------------------------------
//                ambientStores.test.ts - The credential files OpenCode and its bundled Claude agent SDK read, by their fields (item 6, round 25)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync, type PathLike, type StatOptions } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const hidden = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`<${value}>`) === '<[REDACTED]>';
const report = openCodeProjectReport({ providers: { openai: { settings: {} } } });

async function guarded(files: Readonly<Record<string, string>>, env: Readonly<Record<string, string>> = {}, providers?: unknown) {
  const scene = openCodeConfigurationScene({ files, report, env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', ...env },
    ...(providers === undefined ? {} : { providers }) });
  try {
    return await openCodeGuardAfter(scene, 'spawn');
  } finally {
    scene.dispose();
  }
}

const AUTH = JSON.stringify({ anthropic: { type: 'oauth', refresh: 'test-value-0000-oauth-refresh', access: 'test-value-0000-oauth-access', expires: 1 },
  openai: { type: 'api', key: 'test-value-0000-saved-api-key' } });

test('OpenCode\'s own earlier sign-in file, its background service\'s password and every OpenTunnel identity are learned', async () => {
  for (const [files, env] of [[{ 'home/.local/share/opencode/auth.json': AUTH }, {}], [{ 'proj/data/opencode/auth.json': AUTH }, { XDG_DATA_HOME: 'data' }]] as const) {
    const guard = await guarded(files, env);
    for (const value of ['test-value-0000-oauth-refresh', 'test-value-0000-oauth-access', 'test-value-0000-saved-api-key']) assert.equal(hidden(guard, value), true, value);
    assert.equal(guard.redact('anthropic oauth openai api'), 'anthropic oauth openai api');
  }
  const guard = await guarded({
    'home/.local/state/opencode/service.json': JSON.stringify({ id: 'svc', url: 'http://127.0.0.1:4096', password: 'test-value-0000-service-pw', pid: 1 }),
    'home/.local/share/opentunnel/default/token': 'test-value-0000-tunnel-token\n',
    'home/.local/share/opentunnel/default/private-key.pem': '-----BEGIN PRIVATE KEY-----\ntest-value-0000-tunnel-key\n-----END PRIVATE KEY-----',
  });
  for (const value of ['test-value-0000-service-pw', Buffer.from('opencode:test-value-0000-service-pw').toString('base64'), 'test-value-0000-tunnel-token',
    '-----BEGIN PRIVATE KEY-----\ntest-value-0000-tunnel-key\n-----END PRIVATE KEY-----']) assert.equal(hidden(guard, value), true, value);
  assert.equal(guard.redact('http://127.0.0.1:4096'), 'http://127.0.0.1:4096');
});

test('review 28 B P1-2: once OpenCode can use GitHub Copilot, whose Auto routing mints a session token no store holds, protection is partial', async () => {
  const providers = (data: readonly unknown[]) => openCodeConfigurationScene({ report, providers: { data }, env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  const openai = { id: 'openai', integrationID: 'openai', package: '@opencode/ai/providers/openai/responses', settings: {} };
  const copilot = { id: 'github-copilot', integrationID: 'github-copilot', package: '@opencode/ai/providers/openai/responses', settings: {} };
  for (const [data, expected] of [[[openai], { status: 'complete' }],
    [[openai, copilot], { status: 'incomplete', reasons: ['ambient_credentials_untraced'] }]] as const) {
    const scene = providers(data);
    try {
      assert.deepEqual((await openCodeGuardAfter(scene, 'spawn')).protection(), expected);
    } finally {
      scene.dispose();
    }
  }
});

test('review 28 B P1-3: OpenCode\'s background service configuration, in its configuration directory, has its password, its env\'s credentials and any field but its settings learned', async () => {
  const configuration = JSON.stringify({ hostname: '127.0.0.1', port: 49374, cors: ['https://app.example'], password: 'test-value-0000-service-config-pw',
    env: { ANTHROPIC_API_KEY: 'test-value-0000-service-env-key', LOG_LEVEL: 'verbose-info' }, tunnel: { secret: 'test-value-0000-unknown-field' } });
  for (const [files, env] of [[{ 'home/.config/opencode/service.json': configuration }, {}], [{ 'proj/xdg-config/opencode/service.json': configuration },
    { XDG_CONFIG_HOME: 'xdg-config' }]] as const) {
    const guard = await guarded(files, env);
    for (const value of ['test-value-0000-service-config-pw', Buffer.from('opencode:test-value-0000-service-config-pw').toString('base64'),
      'test-value-0000-service-env-key', 'test-value-0000-unknown-field']) assert.equal(hidden(guard, value), true, value);
    assert.equal(guard.redact('127.0.0.1:49374 https://app.example verbose-info'), '127.0.0.1:49374 https://app.example verbose-info');
  }
});

test('a credential-named MCP header in Claude Code\'s configuration keeps its whole value beside a scheme\'s token (Cursor\'s review 35)', async () => {
  const guard = await guarded({ 'home/.claude.json': JSON.stringify({ mcpServers: { db: { type: 'http', url: 'https://db.invalid/mcp',
    headers: { 'X-Db-Password': 'mutual octopus-river', Authorization: 'Splunk tv0000splk' } } } }) });
  for (const value of ['mutual octopus-river', 'octopus-river', 'Splunk tv0000splk', 'tv0000splk']) assert.equal(hidden(guard, value), true, value);
});

test('OpenCode 2.4.2\'s PTY daemon token and the seed of its machine identity, in its state directory, are learned: the seed, 32 raw '
  + 'bytes, as base64url, base64 and hex; a key file OpenCode would refuse teaches nothing', async () => {
  const seed = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 37 + 201) % 256));
  for (const [length, learned] of [[32, true], [31, false]] as const) {
    const scene = openCodeConfigurationScene({ files: { 'home/.local/state/opencode/pty/default/service.json': JSON.stringify({ instance_id: 'pty-instance',
      pid: 1, protocol: 9, socket: '/tmp/opencode-pty-501/default.sock', token: 'test-value-0000-pty-token', features: ['own'] }) }, report,
    env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true' } });
    try {
      mkdirSync(join(scene.home, '.local', 'state', 'opencode', 'machine'), { recursive: true });
      writeFileSync(join(scene.home, '.local', 'state', 'opencode', 'machine', 'home-key'), seed.subarray(0, length), { mode: 0o600 });
      const guard = await openCodeGuardAfter(scene, 'spawn');
      assert.equal(hidden(guard, 'test-value-0000-pty-token'), true);
      for (const form of ['base64url', 'base64', 'hex'] as const) assert.equal(hidden(guard, seed.subarray(0, length).toString(form)), learned, `${length} ${form}`);
      assert.equal(guard.redact('pty-instance /tmp/opencode-pty-501/default.sock'), 'pty-instance /tmp/opencode-pty-501/default.sock');
    } finally {
      scene.dispose();
    }
  }
});

test('Claude Code\'s credentials and settings, which the bundled Claude agent SDK copies: its credential store\'s and its settings\' '
  + 'and configuration\'s credential fields at the floor, their other fields (a scope, a model, a helper, an email) ordinary', async () => {
  const claude = (directory: string) => ({
    [`${directory}/.credentials.json`]: JSON.stringify({ claudeAiOauth: { accessToken: 'test-value-0000-claude-access', refreshToken: 'test-value-0000-claude-refresh',
      expiresAt: 1, scopes: ['user:inference'] } }),
    [`${directory}/settings.json`]: JSON.stringify({ env: { ANTHROPIC_API_KEY: 'test-value-0000-settings-key', ANTHROPIC_MODEL: 'claude-sonnet-4-5' },
      apiKeyHelper: '/usr/local/bin/key-helper.sh' }),
  });
  for (const [files, env] of [[{ ...claude('home/.claude'), 'home/.claude.json': JSON.stringify({ primaryApiKey: 'test-value-0000-primary-key',
    oauthAccount: { emailAddress: 'dev@example.com' } }), 'proj/.claude/settings.local.json': JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'test-value-0000-local-token',
    SHORT_TOKEN: 'abc' } }) }, {}], [claude('proj/claude-config'), { CLAUDE_CONFIG_DIR: 'claude-config' }]] as const) {
    const guard = await guarded(files, env);
    const learned = ['test-value-0000-claude-access', 'test-value-0000-claude-refresh', 'test-value-0000-settings-key'];
    if (!('CLAUDE_CONFIG_DIR' in env)) learned.push('test-value-0000-primary-key', 'test-value-0000-local-token');
    for (const value of learned) assert.equal(hidden(guard, value), true, value);
    const text = 'user:inference claude-sonnet-4-5 /usr/local/bin/key-helper.sh dev@example.com abc';
    assert.equal(guard.redact(text), text);
  }
});

test('review 19: Claude Code\'s global configuration for each OAuth environment (.claude-staging-oauth.json, -local-oauth, '
  + '-custom-oauth) and its cowork settings, which the agent SDK copies beside the rest, have their credential fields learned', async () => {
  const suffixes = ['-staging-oauth', '-local-oauth', '-custom-oauth'];
  for (const [home, directory, env] of [['home', 'home/.claude', {}], ['proj/claude-config', 'proj/claude-config', { CLAUDE_CONFIG_DIR: 'claude-config' }]] as const) {
    const guard = await guarded({
      ...Object.fromEntries(suffixes.map((suffix) => [`${home}/.claude${suffix}.json`, JSON.stringify({ primaryApiKey: `test-value-0000-primary${suffix}`,
        oauthAccount: { emailAddress: 'dev@example.com' } })])),
      [`${directory}/cowork_settings.json`]: JSON.stringify({ env: { ANTHROPIC_API_KEY: 'test-value-0000-cowork-key' }, coworkPlugins: true }),
    }, env);
    for (const value of [...suffixes.map((suffix) => `test-value-0000-primary${suffix}`), 'test-value-0000-cowork-key']) assert.equal(hidden(guard, value), true, `${home} ${value}`);
    assert.equal(guard.redact('dev@example.com'), 'dev@example.com');
  }
});

test('review 19: Claude Code\'s background handoff files, which the Claude Code the agent SDK runs reads, have their tokens learned: '
  + 'the socket tokens (CLAUDE_BG_SOCKET_TOKENS_PATH) and the auth snapshot (CLAUDE_BG_AUTH_SNAPSHOT_PATH)', async () => {
  const guard = await guarded({
    'proj/bg/tokens.json': JSON.stringify({ claimAuth: 'test-value-0000-claim-auth', ptyAuth: 'test-value-0000-pty-auth', rvAuth: 'test-value-0000-rv-auth' }),
    'proj/bg/auth.json': JSON.stringify({ accessToken: 'test-value-0000-snapshot-access', scopes: ['user:inference'], subscriptionType: 'max' }),
  }, { CLAUDE_BG_SOCKET_TOKENS_PATH: 'bg/tokens.json', CLAUDE_BG_AUTH_SNAPSHOT_PATH: 'bg/auth.json' });
  for (const value of ['test-value-0000-claim-auth', 'test-value-0000-pty-auth', 'test-value-0000-rv-auth', 'test-value-0000-snapshot-access']) {
    assert.equal(hidden(guard, value), true, value);
  }
  assert.equal(guard.redact('user:inference max'), 'user:inference max');
  const gateway = await guarded({ 'proj/bg/gateway.json': JSON.stringify({ gatewayToken: 'test-value-0000-snapshot-gateway' }) },
    { CLAUDE_BG_AUTH_SNAPSHOT_PATH: 'bg/gateway.json' });
  assert.equal(hidden(gateway, 'test-value-0000-snapshot-gateway'), true);
});

test('Codex checks 1 and 2: an OpenTunnel profile that is a symbolic link is read through it, as OpenTunnel loads a profile by path, '
  + 'and a key file holding a certificate too (OpenTunnel\'s, CLAUDE_CODE_CLIENT_KEY\'s) gives its key block, never the whole', async () => {
  const key = '-----BEGIN PRIVATE KEY-----\ntest-value-0000-linked-tunnel-key\n-----END PRIVATE KEY-----';
  const client = '-----BEGIN EC PRIVATE KEY-----\ntest-value-0000-combined-client-key\n-----END EC PRIVATE KEY-----';
  const certificate = '-----BEGIN CERTIFICATE-----\nliteral-tunnel-cert-0000\n-----END CERTIFICATE-----';
  const scene = openCodeConfigurationScene({ report, env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', CLAUDE_CODE_CLIENT_KEY: 'client.pem' },
    files: { 'linked/work/token': 'test-value-0000-linked-tunnel-token\n', 'linked/work/private-key.pem': `${certificate}\n${key}\n`,
      'home/.local/share/opentunnel/.keep': '', 'proj/client.pem': `${certificate}\n${client}\n` } });
  try {
    symlinkSync(join(scene.root, 'linked', 'work'), join(scene.home, '.local', 'share', 'opentunnel', 'work'));
    const guard = await openCodeGuardAfter(scene, 'spawn');
    for (const value of ['test-value-0000-linked-tunnel-token', key, client]) assert.equal(hidden(guard, value), true, value);
    assert.equal(guard.redact(certificate), certificate);
  } finally {
    scene.dispose();
  }
});

test('the Claude agent SDK\'s macOS keychain is untraced only once OpenCode can use its Claude agent provider', async () => {
  const claudeAgent = { data: [{ id: 'claude-agent', integrationID: 'claude-agent', name: 'Claude Agent', activation: 'enabled',
    package: '@opencode/ai/providers/anthropic', settings: {} }] };
  assert.deepEqual((await guarded({}, {}, { data: [] })).protection(), { status: 'complete' });
  assert.deepEqual((await guarded({}, {}, claudeAgent)).protection(), process.platform === 'darwin'
    ? { status: 'incomplete', reasons: ['ambient_credentials_untraced'] } : { status: 'complete' });
});

test('the token the Azure CLI prints is untraced only once OpenCode can use an Azure provider and finds an executable `az` on the '
  + 'server\'s PATH', { skip: process.platform === 'win32' && 'POSIX execute bits' }, async () => {
  const azure = { data: [{ id: 'azure', integrationID: 'azure', name: 'Azure', activation: 'enabled', package: '@opencode/ai/providers/azure', settings: {} }] };
  const protection = async (providers: unknown, executable: boolean) => {
    const scene = openCodeConfigurationScene({ files: { 'proj/bin/az': '#!/bin/sh\nexit 1\n' }, report,
      env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', PATH: 'bin' }, providers });
    try {
      if (executable) chmodSync(join(scene.project, 'bin', 'az'), 0o755);
      return (await openCodeGuardAfter(scene, 'spawn')).protection();
    } finally {
      scene.dispose();
    }
  };
  assert.deepEqual(await protection(azure, true), { status: 'incomplete', reasons: ['ambient_credentials_untraced'] });
  assert.deepEqual(await protection(azure, false), { status: 'complete' });
  assert.deepEqual(await protection({ data: [] }, true), { status: 'complete' });
});

test('a PATH lookup the file system never answers ends with the read\'s deadline, as the other reads do, and the Azure CLI it may find '
  + 'is untraced', { skip: process.platform === 'win32' && 'POSIX paths', timeout: 10_000 }, async (t) => {
  const stat = fsPromises.stat;
  t.mock.method(fsPromises, 'stat', (path: PathLike, ...rest: [StatOptions?]) => String(path).endsWith(join('hung', 'az')) ? new Promise(() => undefined) : stat(path, ...rest));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const scene = openCodeConfigurationScene({ files: {}, report, env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', PATH: 'hung' },
    providers: { data: [{ id: 'azure', integrationID: 'azure', name: 'Azure', activation: 'enabled', package: '@opencode/ai/providers/azure', settings: {} }] } });
  // The deadline's own timer keeps the process alive while the lookup waits: `AbortSignal.timeout`'s does not.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 200);
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn', scene.env, deadline.signal);
    assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['ambient_credentials_untraced'] });
  } finally {
    clearTimeout(timer);
    scene.dispose();
  }
});
