// ------------------------------------------------------------------------------------------------
//                expansionDifferential.test.ts - The installed Claude Code's expansion against the provider's, exactly
// ------------------------------------------------------------------------------------------------
// The installed Claude Code (the SDK's bundled build, fake values only, its API pointed at a closed local
// port) loads a throwaway home whose configuration names variables Claude blanks and variables it fills.
// What a stdio server received (its argv and env), what Claude reports for a remote server (its url and
// headers), and what a local listener received from HTTP hooks in settings and in a plugin when one
// prompt loads the project's instructions (its model request fails on the closed port), must equal
// the provider's own expansion at every position, and what the provider learns must be exactly the
// values Claude delivered: never reference syntax Claude used as written (an unset reference, a settings
// `env` entry, a hook header's `${NAME:-default}`), and a URL's credential-named query parameters and its
// password in every form Claude sent them to the listener (the request target, the Basic token) and
// reported. This session does not start plugin LSP servers or monitors. Only historical source checks
// have identified the expanders used by those deferred branches.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { claudeCodeLearnedText } from '../src/node/credentialVariables.js';
import { readClaudeCodeConfigurationReport } from '../src/node/configurationReport.js';
import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import { claudeCodeExpand, claudeCodeHookHeader } from '../src/node/expansion.js';
import { confined } from './support/confinement.js';
import { CLAUDE_CODE_LOOPBACK_ENV } from './support/netGuard.js';
import { cleanUp, closeListener, removeAfterClose, spawnOwned, type OwnedLaunch } from './support/ownedLaunch.js';

const require = createRequire(import.meta.url);
type Query = AsyncIterator<unknown> & { initializationResult(): Promise<unknown>; mcpServerStatus(): Promise<unknown>; getSettings(): Promise<unknown>; close(): void };
const sdk = (() => { try { return require('@anthropic-ai/claude-agent-sdk') as { query(input: Record<string, unknown>): Query }; } catch { return undefined; } })();

const VALUES = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel.example.invalid:4318', OTEL_SERVICE_NAME: 'svc-diff-0001', NPM_TOKEN: 'fake-diff-npm-token-01',
  HTTP_PROXY: 'http://proxy.example.invalid:3128', CLAUDE_CODE_SUBSCRIPTION_TYPE: 'diff-subscription', GIT_CONFIG_PARAMETERS: "'core.x=fake-diff-git'",
  CLAUDE_CODE_OAUTH_TOKEN: 'fake-diff-oauth-token-1', DIFF_TOKEN: 'fake-diff-token-000001', DIFF_REGION: 'eu-diff-region-1', HOOK_TOKEN: 'fake-diff-hook-token-01',
  DIFF_RAW_TOKEN: '${DIFF_MIDDLE}', DIFF_MIDDLE: '${DIFF_LAST}', DIFF_LAST: 'test-value-third-unread',
  DIFF_PADDED_REF: '${DIFF_PADDED_TOKEN}', DIFF_PADDED_TOKEN: '   test-value-padded-0000   ', lower_name: 'lower-diff-value-01' };
/** Settings `env` entries that are only reference syntax, one naming a variable that is set: Claude applies them as written. */
const SETTINGS_ENV = { GITHUB_TOKEN: '${GITHUB_TOKEN}', DIFF_SETTINGS_TOKEN: '${DIFF_SETTINGS_TOKEN}', DIFF_BARE_TOKEN: '$DIFF_BARE_TOKEN',
  DIFF_SETTINGS_FILLED: '${DIFF_TOKEN}' };
const REFERENCES = ['${OTEL_EXPORTER_OTLP_ENDPOINT}', '${OTEL_SERVICE_NAME:-none}', '${NPM_TOKEN}', '${HTTP_PROXY}', '${CLAUDE_CODE_SUBSCRIPTION_TYPE:-none}',
  '${GIT_CONFIG_PARAMETERS}', '${CLAUDE_CODE_OAUTH_TOKEN}', '${DIFF_TOKEN}', '${DIFF_REGION}', '${UNSET_DIFF:-fallback}', '${UNSET_DIFF}',
  '${OTEL_UNSET_DIFF:-otel-default}', '${CLAUDE_BG_SOURCE:-bg-default}', '${DIFF_UNSET_TOKEN}', 'Bearer ${DIFF_UNSET_TOKEN}', '${DIFF_SETTINGS_TOKEN}',
  '${DIFF_BARE_TOKEN}', '${DIFF_SETTINGS_FILLED}', 'Bearer ${GITHUB_TOKEN}'];
const HOOK_HEADERS = { Authorization: 'Bearer $HOOK_TOKEN', 'X-Braced': '${HOOK_TOKEN}', 'X-Unlisted': '$DIFF_TOKEN', 'X-Lower': '$lower_name',
  'X-Npm': '$NPM_TOKEN', 'X-Own': '$CLAUDE_CODE_OAUTH_TOKEN', 'X-Default': '${HOOK_TOKEN:-x}', 'X-Otel': '$OTEL_SERVICE_NAME',
  'X-Api-Key': '${API_KEY:-none}', 'X-Lower-Token': '${lower_token}',
  'X-Neighbor': '${DIFF_REGION}|${UNSET_DIFF}|${UNSET_DIFF:-west}|$OTEL_SERVICE_NAME' };
const ALLOWED = ['HOOK_TOKEN', 'NPM_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OTEL_SERVICE_NAME', 'API_KEY', 'DIFF_REGION', 'UNSET_DIFF'];
/** A remote server at the listener, with a percent-encoded password and credential-named, ordinary and unexpanded query parameters. */
const queryUrl = (port: number) => `http://agent:p%40ss-diff-fake-0001@127.0.0.1:${port}/mcp-query?api_key=fake-diff-query-key-01&region=eu`
  + '&client_secret=fake+diff%2Bplus-01&refresh_token=fake<diff>-angle-01&token=${DIFF_TOKEN}&unset_token=${DIFF_UNSET_TOKEN}';
const QUERY_CREDENTIALS = ['api_key', 'client_secret', 'refresh_token', 'token'];
const HOOK_PATHS = ['/plugin', '/settings'];
/** Far beyond any delay load causes; reaching it is reported as a timeout, never as a difference. */
const BUDGET_MS = 240_000;

const RECORDER = `const fs = require('fs'), path = require('path');
fs.writeFileSync(path.join(__dirname, 'record.json'), JSON.stringify({ argv: process.argv.slice(2), env: process.env }));
setTimeout(() => process.exit(0), 300);`;

async function write(root: string, files: Record<string, unknown>) {
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
  }
}

test('the installed Claude Code\'s expansion is the provider\'s at every MCP position, blank lists included, and at every HTTP hook header', { timeout: BUDGET_MS + 60_000 }, async (t) => {
  if (!sdk) return t.skip('The Claude Agent SDK is not installed.');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-expansion-')));
  const heard: { path: string; headers: IncomingHttpHeaders }[] = [];
  const listener = createServer((request, response) => {
    heard.push({ path: request.url ?? '', headers: request.headers });
    request.resume();
    request.on('end', () => { response.setHeader('content-type', 'application/json'); response.end('{}'); });
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = (listener.address() as AddressInfo).port;
  const running: { query?: Query; launch?: OwnedLaunch } = {};
  t.after(() => cleanUp(
    () => running.query?.close(),
    () => running.launch?.ended(),
    () => closeListener(listener),
    () => removeAfterClose([running.launch], root),
  ));
  const [home, project, plugin] = [join(root, 'home'), join(root, 'project'), join(root, 'plugins', 'demo')];
  const hook = (path: string) => ({ UserPromptSubmit: [{ hooks: [{ type: 'http', url: `http://127.0.0.1:${port}/${path}`, headers: HOOK_HEADERS, allowedEnvVars: ALLOWED }] }] });
  await write(root, {
    'recorder.cjs': RECORDER,
    'project/CLAUDE.md': '# Project\n',
    'home/.claude/settings.json': { hooks: hook('settings'), env: SETTINGS_ENV },
    'home/.claude/.claude.json': { hasCompletedOnboarding: true, mcpServers: {
      'blank-stdio': { command: 'node', args: [join(root, 'recorder.cjs'), ...REFERENCES], env: Object.fromEntries(REFERENCES.map((text, index) => [`E${index}`, text])) },
      'blank-http': { type: 'http', url: 'http://127.0.0.1:9/${DIFF_REGION}/${OTEL_SERVICE_NAME:-none}/${NPM_TOKEN}',
        headers: { ...Object.fromEntries(REFERENCES.map((text, index) => [`X-H${index}`, text])), Authorization: 'Bearer ${GITHUB_TOKEN}' } },
      'query-http': { type: 'http', url: queryUrl(port), headers: { 'X-Raw-Key': '${DIFF_RAW_TOKEN}', 'X-Settings-Key': '${DIFF_SETTINGS_FILLED}', 'X-Padded-Key': '${DIFF_PADDED_REF}' } } } },
    'plugins/demo/.claude-plugin/plugin.json': { name: 'demo', version: '0.0.1' },
    'plugins/demo/hooks/hooks.json': { hooks: hook('plugin') },
  });
  const env = { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ANTHROPIC_API_KEY: 'sk-ant-api03-FAKE-diff-key-00000',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ...CLAUDE_CODE_LOOPBACK_ENV, ...VALUES };
  const spawnClaudeCodeProcess = (spawned: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => {
    const launch = spawnOwned(...confined(spawned.command, spawned.args, undefined, { cwd: spawned.cwd, env: spawned.env, workspace: root, reach: [port] }), { cwd: spawned.cwd, env: spawned.env, signal: spawned.signal, stdio: ['pipe', 'pipe', 'ignore'] });
    launch.child.on('error', () => undefined);
    running.launch = launch;
    return launch.child;
  };
  // One prompt, sent once Claude has initialized and loaded its plugins, fires every UserPromptSubmit hook (InstructionsLoaded can fire
  // before a plugin's hooks are registered under load); the request it makes fails on the closed port.
  let initialized!: () => void;
  const ready = new Promise<void>((resolve) => { initialized = resolve; });
  async function* prompt() {
    await ready;
    yield { type: 'user', message: { role: 'user', content: 'Hello.' }, parent_tool_use_id: null, session_id: '' };
    await new Promise(() => undefined);
  }
  const query = sdk.query({ prompt: prompt(), options: { cwd: project, env, settingSources: ['user', 'project', 'local'],
    plugins: [{ type: 'local', path: plugin }], spawnClaudeCodeProcess } });
  running.query = query;
  void (async () => { try { for await (const _ of query as unknown as AsyncIterable<unknown>) { /* drain Claude's frames */ } } catch { /* closed */ } })();
  await query.initializationResult();
  initialized();
  const hooked = () => heard.filter((entry) => HOOK_PATHS.includes(entry.path));
  const dialed = () => heard.find((entry) => entry.path.startsWith('/mcp-query?'));
  const started = Date.now();
  while (!existsSync(join(root, 'record.json')) || hooked().length < 2 || !dialed()) {
    if (Date.now() - started > BUDGET_MS) {
      assert.fail(`timed out after ${BUDGET_MS / 1000} s waiting for Claude Code (stdio record ${existsSync(join(root, 'record.json')) ? 'written' : 'missing'}, `
        + `hook calls heard: ${hooked().map((entry) => entry.path).join(', ') || 'none'} of ${HOOK_PATHS.join(', ')}, remote server `
        + `${dialed() ? 'dialed' : 'not dialed'}): a timeout, not a mapping difference`);
    }
    await delay(100);
  }
  const received = JSON.parse(await readFile(join(root, 'record.json'), 'utf8')) as { argv: string[]; env: Record<string, string> };

  const report = await readClaudeCodeConfigurationReport(query);
  assert.deepEqual(report.settingsEnv, SETTINGS_ENV, 'Claude applies a settings `env` that is only reference syntax as written');
  const applied = { ...env, ...SETTINGS_ENV };
  const local = (text: string) => claudeCodeExpand(text, applied).text;
  const remote = (text: string) => claudeCodeExpand(text, applied, { remoteSink: true }).text;
  assert.deepEqual(received.argv, REFERENCES.map(local), 'a stdio server\'s args');
  assert.deepEqual(REFERENCES.map((_, index) => received.env[`E${index}`]), REFERENCES.map(local), 'a stdio server\'s env');
  for (const literal of ['${DIFF_UNSET_TOKEN}', 'Bearer ${DIFF_UNSET_TOKEN}', '${DIFF_SETTINGS_TOKEN}', '$DIFF_BARE_TOKEN', '${DIFF_TOKEN}', 'Bearer ${GITHUB_TOKEN}']) {
    assert.ok(received.argv.includes(literal), `${literal}: Claude passed the reference through as written`);
  }
  for (const [name, text] of Object.entries(SETTINGS_ENV)) {
    assert.equal(received.env[name], text, `${name}: Claude applies its settings \`env\` unexpanded to the environment a stdio server inherits`);
  }
  const configOf = (name: string) => report.servers?.find((server) => server.name === name)?.config as { url: string; headers: Record<string, string> };
  const reported = configOf('blank-http');
  assert.equal(reported.url, remote('http://127.0.0.1:9/${DIFF_REGION}/${OTEL_SERVICE_NAME:-none}/${NPM_TOKEN}'), 'a remote server\'s url');
  assert.deepEqual(REFERENCES.map((_, index) => reported.headers[`X-H${index}`]), REFERENCES.map(remote), 'a remote server\'s headers');
  assert.equal(reported.headers.Authorization, 'Bearer ${GITHUB_TOKEN}', 'a remote server\'s Authorization header, as written');
  assert.equal(configOf('query-http').url, remote(queryUrl(port)), 'a remote server\'s url with a password and a query, as written');
  const target = new URL(remote(queryUrl(port)));
  const sent = dialed()!;
  assert.equal(sent.path, `${target.pathname}${target.search}`, 'Claude requests the parser\'s serialization of the url');
  assert.deepEqual(configOf('query-http').headers, { 'X-Raw-Key': '${DIFF_MIDDLE}', 'X-Settings-Key': '${DIFF_TOKEN}', 'X-Padded-Key': '${DIFF_PADDED_TOKEN}' });
  assert.equal(sent.headers['x-raw-key'], '${DIFF_LAST}');
  assert.equal(sent.headers['x-settings-key'], VALUES.DIFF_TOKEN);
  assert.equal(sent.headers['x-padded-key'], 'test-value-padded-0000');
  const basic = sent.headers.authorization?.replace(/^Basic /u, '') ?? '';
  assert.equal(Buffer.from(basic, 'base64').toString('utf8'), 'agent:p@ss-diff-fake-0001', 'Claude sends the decoded userinfo as a Basic token');
  assert.deepEqual(hooked().map((entry) => entry.path).sort(), HOOK_PATHS);
  for (const entry of hooked()) {
    for (const [name, text] of Object.entries(HOOK_HEADERS)) {
      assert.equal(entry.headers[name.toLowerCase()] ?? '', claudeCodeHookHeader(text, new Set(ALLOWED), new Set(), env).text, `${entry.path} hook header ${name}`);
    }
    assert.equal(entry.headers['x-neighbor'], 'eu-diff-region-1||${UNSET_DIFF:-west}|', `${entry.path}: filled, missing, literal default and blanked`);
    assert.equal(entry.headers['x-api-key'], '${API_KEY:-none}', `${entry.path}: the hook expander has no default form`);
  }

  const diverged: string[] = [];
  const learned = new Set((await claudeCodeReportedCredentials(report, { env, cwd: project, plugins: new Map([['demo', plugin]]),
    onDiverged: (name) => diverged.push(name) })).map(claudeCodeLearnedText));
  assert.deepEqual(diverged, []);
  for (const blanked of [VALUES.OTEL_EXPORTER_OTLP_ENDPOINT, VALUES.OTEL_SERVICE_NAME, VALUES.CLAUDE_CODE_SUBSCRIPTION_TYPE, VALUES.lower_name]) {
    assert.ok(!learned.has(blanked), `${blanked}: Claude sends it nowhere, so it is not learned`);
  }
  for (const delivered of [VALUES.DIFF_TOKEN, VALUES.NPM_TOKEN, VALUES.HOOK_TOKEN, VALUES.DIFF_RAW_TOKEN, VALUES.DIFF_MIDDLE]) assert.ok(learned.has(delivered), `${delivered} is learned`);
  const valuesIn = (text: string) => new Map(text.slice(text.indexOf('?') + 1).split('&').map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
  const [sentValues, reportedValues] = [valuesIn(sent.path), valuesIn(configOf('query-http').url)];
  const forms = QUERY_CREDENTIALS.flatMap((name) => [sentValues.get(name)!, reportedValues.get(name)!, new URLSearchParams(`v=${sentValues.get(name)}`).get('v')!]);
  for (const delivered of [...forms, 'p%40ss-diff-fake-0001', 'p@ss-diff-fake-0001', basic]) {
    assert.ok(learned.has(delivered), `${delivered}: a credential-named query parameter and the password, in each form Claude sent or reported`);
  }
  for (const literal of ['${DIFF_UNSET_TOKEN}', '${DIFF_SETTINGS_TOKEN}', '$DIFF_BARE_TOKEN', '${DIFF_TOKEN}', '${GITHUB_TOKEN}', '${API_KEY:-none}',
    '${lower_token}']) {
    assert.ok(![...learned].some((value) => value.includes(literal)), `${literal}: reference syntax Claude used as written is never learned`);
  }
  for (const ordinary of ['none', 'eu', VALUES.DIFF_LAST]) assert.ok(!learned.has(ordinary), `${ordinary}: a short default and an ordinary query value stay ordinary`);
});
