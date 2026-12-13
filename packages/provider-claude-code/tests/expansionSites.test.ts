// ------------------------------------------------------------------------------------------------
//                expansionSites.test.ts - Every site Claude Code expands, through the public driver (checklist 6)
// ------------------------------------------------------------------------------------------------
// Each case writes the configuration a site reads into a throwaway home or project, runs a turn whose
// text holds the value that site would deliver, and reads what the provider published: a value Claude
// delivers is replaced, one Claude blanks stays ordinary text, and a site whose value the provider
// cannot know is reported untraced (readiness, a diagnostic, the first turn's warning).

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { openTestInstance, openTestSession, runTestTurn, temporaryDirectory } from './support/harness.js';

const PLACEHOLDER = '[REDACTED]';
const UNTRACED = 'claude_code_configuration_untraced';

/** A turn whose text is `text`, and Claude's report: its effective settings and its MCP servers. */
function reporting(text: string, effective: Record<string, unknown>, servers: readonly unknown[] = []): ClaudeCodeSdkFixture {
  const fixture = loadClaudeCodeFixture('structured-output');
  let first = true;
  const events = fixture.events.flatMap((event) => {
    const message = event.message as { type?: string; event?: { delta?: { type?: string; text?: string } } } | undefined;
    if (message?.type !== 'stream_event' || message.event?.delta?.type !== 'text_delta') return [event];
    if (!first) return [];
    first = false;
    return [{ ...event, message: { ...message, event: { ...message.event, delta: { ...message.event.delta, text } } } }];
  });
  return { ...fixture, events: [...events, { kind: 'client_result', action: 'getSettings', result: { effective, sources: [] } },
    { kind: 'client_result', action: 'mcpServerStatus', result: servers }] } as ClaudeCodeSdkFixture;
}

async function write(entries: Record<string, unknown>): Promise<void> {
  for (const [path, value] of Object.entries(entries)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  }
}

async function published(t: Parameters<typeof temporaryDirectory>[0], fixture: ClaudeCodeSdkFixture, home: string, env: Record<string, string>,
  options: Record<string, unknown> = {}) {
  const { instance, directory, diagnostics } = await openTestInstance(t, [fixture],
    { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...env }, ...options });
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
  await session.close({ reason: 'shutdown' });
  const readiness = await instance.checkReadiness();
  return { text: JSON.stringify(turn.outputs), events: turn.events, diagnostics, readiness, directory };
}

const reasons = (diagnostics: readonly unknown[]) => diagnostics.map((entry) => (entry as { reasonCode?: string }).reasonCode);
const warnings = (events: readonly { type: string; payload: unknown }[]) =>
  events.filter((event) => event.type === 'runtime.warning').map((event) => (event.payload as { code: string }).code);

test('a name Claude Code blanks is never learned: OTEL_* in a server\'s env and args, in a file and in the application\'s servers', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const endpoint = 'http://otel.example.invalid:4318';
  const server = { command: 'exporter', args: ['--endpoint=${OTEL_EXPORTER_OTLP_ENDPOINT}'], env: { OTEL_EXPORTER_OTLP_ENDPOINT: '${OTEL_EXPORTER_OTLP_ENDPOINT}' } };
  const fixture = reporting(`exporting to ${endpoint} now`, {}, [{ name: 'otel', status: 'failed', scope: 'user', source: 'user',
    config: { type: 'stdio', command: 'exporter', args: ['--endpoint='] } }]);
  await write({ [join(home, '.claude', '.claude.json')]: { mcpServers: { otel: server } } });
  const run = await published(t, fixture, home, { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }, { mcpServers: { app: { type: 'stdio', ...server } } });
  assert.ok(run.text.includes(`exporting to ${endpoint} now`), 'Claude sent "" there, so the endpoint stays ordinary text');
});

test('an HTTP hook\'s header is filled as Claude fills it: an allowed variable is learned, an unlisted one never sent', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const token = 'test-value-0000-hook-token';
  const hooks = { UserPromptSubmit: [{ hooks: [{ type: 'http', url: 'http://127.0.0.1:9/hook',
    headers: { Authorization: 'Bearer $MY_TOKEN', 'X-Unlisted': '${UNLISTED_TOKEN}' }, allowedEnvVars: ['MY_TOKEN'] }] }] };
  // The token reaches Claude in its environment, which teaches the provider nothing by name; only the hook's header can.
  await write({ [join(home, '.claude', 'settings.json')]: { hooks } });
  const unlisted = 'ordinary-unlisted-value-0000';
  const run = await published(t, reporting(`hook said ${token} and ${unlisted}`, { hooks }), home, { MY_TOKEN: token, UNLISTED_TOKEN: unlisted });
  assert.ok(!run.text.includes(token), 'the hook token is never published');
  assert.ok(run.text.includes(PLACEHOLDER));
  assert.ok(run.text.includes(unlisted), 'a name outside allowedEnvVars is sent as "", so its value stays ordinary');
});

test('an HTTP hook\'s header sent as written: reference syntax is no secret, and a default inside it is judged as a literal', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const fallback = 'fake-hook-default-key-01';
  // The hook expander has no default form and takes upper-case names only: these reach the endpoint as written.
  const hooks = { UserPromptSubmit: [{ hooks: [{ type: 'http', url: 'http://127.0.0.1:9/hook', allowedEnvVars: ['API_KEY', 'HOOK_KEY'],
    headers: { 'X-Api-Key': '${API_KEY:-none}', 'X-Hook-Key': `\${HOOK_KEY:-${fallback}}`, Authorization: 'Bearer ${github_token}',
      'X-Upstream': 'Bearer ${upstream_session_token}' } }] }] };
  await write({ [join(home, '.claude', 'settings.json')]: { hooks } });
  // The last is under a name with no credential term, where only a scheme token of 16 characters or more is a secret.
  const ordinary = '${API_KEY:-none} none Bearer ${github_token} Bearer ${upstream_session_token}';
  const run = await published(t, reporting(`hook said ${ordinary} ${fallback}`, { hooks }), home, {});
  assert.ok(run.text.includes(`hook said ${ordinary} ${PLACEHOLDER}`), run.text.slice(run.text.indexOf('hook said'), run.text.indexOf('hook said') + 200));
});

test('a plugin\'s hooks and LSP servers are evaluated where Claude fills them', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const plugin = join(home, '.claude', 'plugins', 'demo');
  const values = { hook: 'FAKE-plugin-hook-token-01', lspArg: 'FAKE-lsp-arg-token-0001', lspEnv: 'FAKE-lsp-env-secret-01', lspInit: 'FAKE-lsp-init-token-01' };
  await write({
    [join(plugin, '.claude-plugin', 'plugin.json')]: { name: 'demo', version: '0.0.1', lspServers: { demo: { command: 'demo-lsp',
      args: ['--token=${LSP_ARG_TOKEN}'], env: { LSP_SECRET: '${LSP_ENV_SECRET}' }, extensionToLanguage: { '.demo': 'demo' },
      initializationOptions: { auth: { token: '${LSP_INIT_TOKEN}' } } } } },
    [join(plugin, 'hooks', 'hooks.json')]: { hooks: { SessionStart: [{ hooks: [{ type: 'http', url: 'http://127.0.0.1:9/plugin',
      headers: { 'X-Plugin-Token': '${PLUGIN_HOOK_TOKEN}' }, allowedEnvVars: ['PLUGIN_HOOK_TOKEN'] }] }] } },
  });
  const run = await published(t, reporting(`said ${Object.values(values).join(' ')}`, {}), home,
    { PLUGIN_HOOK_TOKEN: values.hook, LSP_ARG_TOKEN: values.lspArg, LSP_ENV_SECRET: values.lspEnv, LSP_INIT_TOKEN: values.lspInit });
  for (const [site, value] of Object.entries(values)) assert.ok(!run.text.includes(value), `${site} is never published`);
});

test('a headersHelper and a frontmatter hook are untraced: readiness, one diagnostic and the first turn say protection is incomplete', { timeout: 60_000 }, async (t) => {
  for (const site of ['headersHelper', 'frontmatter'] as const) {
    const home = await temporaryDirectory(t);
    await write(site === 'headersHelper'
      // A literal Authorization header: the server keeps no sign-in in Claude's keychain, which macOS reports untraced on its own.
      ? { [join(home, '.claude', '.claude.json')]: { mcpServers: { remote: { type: 'http', url: 'https://mcp.example.invalid', headersHelper: './headers.sh',
        headers: { Authorization: 'Bearer fake-helper-header-token-01' } } } } }
      : { [join(home, '.claude', 'agents', 'reviewer.md')]: '---\nname: reviewer\nhooks:\n  Stop:\n    - hooks:\n        - type: http\n          url: http://127.0.0.1:9\n---\nReview.\n' });
    const run = await published(t, reporting('nothing secret', {}), home, {});
    assert.equal(reasons(run.diagnostics).filter((reason) => reason === UNTRACED).length, 1, `${site}: one diagnostic`);
    assert.ok(warnings(run.events).includes(UNTRACED), `${site}: the first turn warns`);
    assert.equal((run.readiness.diagnostics.data as { outputProtection?: { status?: string } }).outputProtection?.status, 'incomplete', `${site}: readiness`);
  }
});
