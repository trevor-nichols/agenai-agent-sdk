// ------------------------------------------------------------------------------------------------
//                credentialReportFields.test.ts - What Claude Code's MCP report carries, omits and projects
// ------------------------------------------------------------------------------------------------
// The report is authoritative only for the fields it carries. Both releases give a WebSocket server no `config`; for a managed
// server they report the URL's origin and `(value set by your organization)` for each header value. A field the report omits
// or projects is taken from the server's definition, or from Claude's effective settings, when one supplies it; else, for a
// transport that can carry a credential, output protection is reported incomplete. The marker is never learned: an assistant
// message quoting it stays as it is. A missing report is a reason readiness lists beside earlier ones, and the next session warns.

import assert from 'node:assert/strict';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { publishedTurn, reporting, turnIn, UNTRACED } from './support/configuredTurns.js';
import { openTestInstance, temporaryDirectory } from './support/harness.js';

const MARKER = '(value set by your organization)';
const FIELDS = 'claude_code_mcp_fields_unreported';
const UNREPORTED = 'claude_code_mcp_status_unreported';
const WS_TOKEN = 'test-value-0093-websocket';
const WS = { type: 'ws', url: 'wss://ws.example.invalid/mcp', headers: { Authorization: `Bearer ${WS_TOKEN}` } };
const [URL_SECRET, QUERY, MANAGED] = ['test-value-0094-userinfo', 'test-value-0095-query', 'test-value-0096-managed'];
const POLICY = { type: 'http', url: `https://fixture:${URL_SECRET}@corp.example.invalid/mcp?token=${QUERY}`, headers: { Authorization: `Bearer ${MANAGED}` } };
/** The managed server as both releases' status serializer projects it (`STt`/`GUt`): the URL's origin, then `/…`; each header value the marker. */
const PROJECTED = { name: 'corp', status: 'failed', transport: 'http', scope: 'managed', source: 'managed',
  config: { type: 'http', url: 'https://corp.example.invalid/\u2026', headers: { Authorization: MARKER } } };

type Diagnostic = { reasonCode?: string; outcome?: string };
const codes = (diagnostics: readonly unknown[]) => (diagnostics as Diagnostic[]).map((entry) => entry.reasonCode);
const reasons = async (instance: Awaited<ReturnType<typeof openTestInstance>>['instance']) =>
  ((await instance.checkReadiness()).diagnostics.data as { outputProtection?: { reasonCode?: string; reasonCodes?: string[] } }).outputProtection;

/** A turn echoing `text` beside Claude's report of `servers`, its effective settings holding `effective`, over a repository below which it opens. */
async function reported(t: TestContext, text: string, servers: readonly unknown[], home: (root: string, own: string) => Record<string, unknown>, effective = {}) {
  const fixture = reporting(text, {}, servers);
  const events = fixture.events.map((event) => (event.action === 'getSettings'
    ? { ...event, result: { effective: { env: {}, ...effective }, sources: [] } } : event));
  const own = await realpath(await temporaryDirectory(t));
  const { instance, directory, diagnostics } = await openTestInstance(t, [{ ...fixture, events } as ClaudeCodeSdkFixture],
    { env: { CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(own, 'managed') } });
  await mkdir(join(directory, 'project', '.git'), { recursive: true });
  await mkdir(join(directory, 'project', 'app'), { recursive: true });
  const root = await realpath(join(directory, 'project'));
  const files = Object.entries(home(root, own));
  await writeFiles(own, Object.fromEntries(files.filter(([path]) => path.startsWith('managed/'))));
  await writeFiles(directory, Object.fromEntries(files.filter(([path]) => !path.startsWith('managed/'))));
  const published = await publishedTurn(instance, join(root, 'app'));
  return { published, diagnostics, instance };
}

test('a WebSocket server, which the report gives no configuration, is masked from its definition, and nothing is incomplete', { timeout: 60_000 }, async (t) => {
  const run = await reported(t, `ws ${WS_TOKEN}`, [{ name: 'ws', status: 'connected', transport: 'ws', scope: 'user', source: 'user' }],
    () => ({ '.claude/.claude.json': { mcpServers: { ws: WS } } }));
  assert.ok(run.published.includes(`ws ${PLACEHOLDER}`), run.published.slice(0, 300));
  assert.ok(!codes(run.diagnostics).includes(FIELDS) && !codes(run.diagnostics).includes(UNTRACED));
});

test('a WebSocket server the report gives no configuration and no file defines leaves output protection incomplete', { timeout: 60_000 }, async (t) => {
  const run = await reported(t, `ws ${WS_TOKEN}`, [{ name: 'ws', status: 'connected', transport: 'ws', scope: 'local', source: 'local' }],
    (root) => ({ '.claude/.claude.json': { projects: { [root]: { mcpServers: { ws: WS } } } } }));
  assert.ok(run.published.includes(`ws ${WS_TOKEN}`), 'the provider cannot know it');
  assert.ok(run.published.includes(FIELDS), 'the turn warns');
  assert.ok((await reasons(run.instance))?.reasonCodes?.includes(FIELDS));
});

for (const [label, home, effective] of [
  ['managed policy\'s file', (_root: string) => ({ 'managed/managed-settings.json': { managedMcpServers: { corp: POLICY } } }), {}],
  ['Claude\'s effective settings', (_root: string) => ({}), { managedMcpServers: { corp: POLICY } }],
] as const) {
  test(`a managed server's projected report is read from ${label}: its values are masked, the marker in a message is not`, { timeout: 60_000 }, async (t) => {
    const run = await reported(t, `${MANAGED} ${URL_SECRET} ${QUERY} | status: ${MARKER}`, [PROJECTED], home, effective);
    assert.ok(run.published.includes(`${PLACEHOLDER} ${PLACEHOLDER} ${PLACEHOLDER} | status: ${MARKER}`), run.published.slice(0, 400));
    assert.deepEqual(codes(run.diagnostics).filter((code) => code === UNTRACED || code === FIELDS || code === 'claude_code_configuration_mirror_diverged'), []);
  });
}

test('a managed server\'s projected report no source supplies: the marker is never learned, and output protection is incomplete', { timeout: 60_000 }, async (t) => {
  const run = await reported(t, `status: ${MARKER}`, [PROJECTED], () => ({}));
  assert.ok(run.published.includes(`status: ${MARKER}`), run.published.slice(0, 300));
  assert.ok((await reasons(run.instance))?.reasonCodes?.includes(FIELDS));
});

test('a status read still pending at the end of its wait: readiness lists it after an earlier reason, and the next session warns', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  // A server with a headers helper is untraced: the instance's first reason.
  await writeFiles(home, { '.claude/.claude.json': { mcpServers: { helper: { type: 'http', url: 'https://helper.example.invalid/mcp',
    headers: { Authorization: 'Bearer test-value-0097-helper' }, headersHelper: '/bin/true' } } } });
  let calls = 0;
  const { instance, directory, diagnostics } = await openTestInstance(t, [reporting('first', {}, []), reporting('second', {}, [])],
    { limits: { credentialReadMs: 300 }, env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') } },
    { holdReads: (action) => (action === 'mcpServerStatus' && calls++ === 0 ? new Promise<void>(() => undefined) : undefined) });
  await turnIn(instance, directory);
  assert.deepEqual((diagnostics as Diagnostic[]).filter((entry) => entry.reasonCode === UNREPORTED).map((entry) => entry.outcome), ['pending']);
  assert.deepEqual(await reasons(instance), { status: 'incomplete', reasonCode: UNTRACED, reasonCodes: [UNTRACED, UNREPORTED] });
  const next = await turnIn(instance, directory);
  const warnings = next.events.flatMap((event: { type: string; payload: unknown }) => event.type === 'runtime.warning' ? [(event.payload as { code: string }).code] : []);
  assert.ok(warnings.includes(UNREPORTED) && warnings.includes(UNTRACED), JSON.stringify(warnings));
});

test('a WebSocket server the report gives no configuration, beside a stdio definition of its name: no compatible source, so incomplete', { timeout: 60_000 }, async (t) => {
  // The file changed after Claude loaded it: a stdio definition cannot supply a WebSocket server's fields.
  const run = await reported(t, `ws ${WS_TOKEN}`, [{ name: 'ws', status: 'connected', transport: 'ws', scope: 'user', source: 'user' }],
    () => ({ '.claude/.claude.json': { mcpServers: { ws: { command: '/bin/ws-stand-in' } } } }));
  assert.ok((await reasons(run.instance))?.reasonCodes?.includes(FIELDS), JSON.stringify(await reasons(run.instance)));
});

test('a stdio server Claude reports with no definition the files show: its omitted env is reported unavailable', { timeout: 60_000 }, async (t) => {
  const run = await reported(t, 'tool', [{ name: 'tool', status: 'failed', transport: 'stdio', scope: 'local', source: 'local',
    config: { type: 'stdio', command: '/bin/tool-mcp', args: ['--serve'] } }], () => ({}));
  assert.ok((await reasons(run.instance))?.reasonCodes?.includes(FIELDS), JSON.stringify(await reasons(run.instance)));
});

test('a managed server whose projected header its only same-transport definition does not supply: output protection is incomplete', { timeout: 60_000 }, async (t) => {
  const run = await reported(t, `status: ${MARKER}`, [PROJECTED],
    () => ({ 'managed/managed-settings.json': { managedMcpServers: { corp: { type: 'http', url: POLICY.url } } } }));
  assert.ok((await reasons(run.instance))?.reasonCodes?.includes(FIELDS), JSON.stringify(await reasons(run.instance)));
});
