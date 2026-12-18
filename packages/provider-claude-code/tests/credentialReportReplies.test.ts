// ------------------------------------------------------------------------------------------------
//                credentialReportReplies.test.ts - Each of Claude Code's report replies is learned as it arrives
// ------------------------------------------------------------------------------------------------
// Claude answers its MCP status and its settings separately. The status reply's own values (a header, the Basic of a client ID
// it names) reach the guard the moment that reply settles, whatever the settings reply and the provider's file reads still do, so
// stderr held until the report's wait ends is never released through a guard that lacks them. Every way a process's hold ends
// without that reply is recorded, with why: the status failed beside settings still pending, it was still pending when the wait
// ended, or the process ended before it answered. Readiness lists each reason after any earlier one. A reply value its definition
// decides is read against the files already read (tests/credentialReportWaits.test.ts has the release before any file read).

import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { withSlowSettings } from './support/learning.js';
import { INITIALIZE, openRealPeer, until, type ScriptedClaudeCodePeerStep } from './support/realPeer.js';
import { reply, scripted, WITHHELD, type Diagnostic } from './support/reportPeer.js';
import { sdkSpellings } from './support/tokenRequestStores.js';

const ID = 'reply client+1';
const SECRET = 'test-value-0091+/ =%&é-reply';
const HEADER = 'test-value-0092-reply-header';
const UNREPORTED = 'claude_code_mcp_status_unreported';
const PENDING = 'claude_code_mcp_values_pending';
const TEAM = { type: 'http', url: 'https://team.example.invalid/mcp', headers: { Authorization: 'Bearer test-value-0103-team', 'X-Team': 'platform' } };
const DEFINITION = { type: 'http', url: 'https://reply.example.invalid/mcp', headers: { Authorization: `Bearer ${HEADER}` }, oauth: { clientId: ID } };
const STATUS = { type: 'control_response', response: { subtype: 'success', request_id: 'recorded-status-0',
  response: { mcpServers: [{ name: 'svc', status: 'failed', transport: 'http', scope: 'local', source: 'local', config: DEFINITION }] } } };
const FAILED = { type: 'control_response', response: { subtype: 'error', request_id: 'recorded-status-0', error: 'Claude Code did not answer.' } };
const SETTINGS = { type: 'control_response', response: { subtype: 'success', request_id: 'recorded-settings-0', response: { effective: {}, sources: [] } } };

test('a stalled policy scan preserves the opening budget for a reported startup credential', { timeout: 30_000 }, async (t) => {
  const policy = await temporaryDirectory(t);
  const secret = 'synthetic-settings-only-credential-0104';
  const settings = reply('recorded-settings-0', { effective: { env: { ANTHROPIC_API_KEY: secret } }, sources: [] });
  await withSlowSettings(join(policy, 'managed-settings.d/10-slow.json'), async () => {
    const run = await scripted(t, {
      responses: { initialize: [INITIALIZE], get_settings: [settings], mcp_status: [reply('recorded-status-0', { mcpServers: [] })] },
      steps: [{ awaitControl: 'get_settings' }, { pause: 50 }, { respond: 'get_settings' }],
    }, `process.stderr.write(${JSON.stringify(`startup: ${secret} end\n`)});`, undefined, {
      env: { CLAUDE_CODE_MANAGED_SETTINGS_PATH: policy }, limits: { credentialReadMs: 750 },
    });
    assert.equal(await run.opened, true);
    assert.equal(run.text(), `startup: ${PLACEHOLDER} end\n`);
    assert.ok(!run.diagnostics.some((entry) => entry.reasonCode === 'claude_code_credentials_unsettled'));
  });
});

/** A session over the real SDK and a scripted peer that writes `stderr` as it starts (and then, with `exit`, exits). */
async function session(t: TestContext, responses: Readonly<Record<string, readonly unknown[]>>, steps: ScriptedClaudeCodePeerStep[], stderr: string, exit = false) {
  const received: Buffer[] = [];
  const diagnostics: Diagnostic[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE], ...responses }, steps }, { limits: { credentialReadMs: 1_500 },
    stderr: (chunk) => { received.push(Buffer.from(chunk)); }, onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic as Diagnostic); } });
  // The server is the local scope of the repository root, which the provider's own reading misses below it: only the reply names it.
  await mkdir(join(peer.directory, 'project', '.git'), { recursive: true });
  await mkdir(join(peer.directory, 'project', 'app'), { recursive: true });
  const root = await realpath(join(peer.directory, 'project'));
  await writeFiles(peer.directory, { '.claude/.credentials.json': { mcpOAuthClientConfig: { 'svc|0123456789abcdef': { clientSecret: SECRET } } },
    '.claude/.claude.json': { projects: { [root]: { mcpServers: { svc: DEFINITION } } } } });
  const executable = join(peer.directory, 'claude');
  const source = await readFile(executable, 'utf8');
  const anchor = 'function session() {';
  await writeFile(executable, source.replace(anchor, `${anchor} process.stderr.write(${JSON.stringify(stderr)});${exit ? ' process.exit(3);' : ''}`));
  const text = () => Buffer.concat(received).toString('utf8');
  const opened = Promise.resolve(peer.session(undefined, join(root, 'app'))).then(async (open) => { await open.close({ reason: 'shutdown' }); return true; }, () => false);
  await until(() => text().includes('\n'));
  const protection = async () => ((await peer.instance.checkReadiness()).diagnostics.data as { outputProtection?: { reasonCodes?: string[] } }).outputProtection;
  return { text, diagnostics, opened, protection };
}

test('a status reply that arrives beside a withheld settings reply is learned at once: stderr released at the wait\'s end is masked', { timeout: 60_000 }, async (t) => {
  const { basic } = await sdkSpellings(ID, SECRET);
  const run = await session(t, { mcp_status: [STATUS], get_settings: [SETTINGS] }, WITHHELD('get_settings'), `startup: ${HEADER} ${basic!} | ${ID} end\n`);
  assert.equal(run.text(), `startup: ${PLACEHOLDER} ${PLACEHOLDER} | ${ID} end\n`);
  assert.equal(await run.opened, true);
  assert.ok(!run.diagnostics.some((entry) => entry.reasonCode === UNREPORTED), 'the status reply settled');
});

for (const [label, responses, steps, outcome, exit] of [
  ['a status reply that fails beside a withheld settings reply', { mcp_status: [FAILED], get_settings: [SETTINGS] }, WITHHELD('get_settings'), 'failed', false],
  ['a status reply still pending when the wait for the report ends', { mcp_status: [STATUS] }, WITHHELD('mcp_status'), 'pending', false],
  ['a process that ends before Claude Code answers its initialization', {}, [], 'exited', true],
] as const) {
  test(`${label}: its hold is released with why, and readiness lists that reason`, { timeout: 60_000 }, async (t) => {
    const run = await session(t, responses, [...steps], `startup: ${HEADER} end\n`, exit);
    await run.opened;
    await until(() => run.diagnostics.some((entry) => entry.reasonCode === UNREPORTED));
    assert.deepEqual(run.diagnostics.filter((entry) => entry.reasonCode === UNREPORTED).map((entry) => entry.outcome), [outcome]);
    assert.ok((await run.protection())?.reasonCodes?.includes(UNREPORTED), JSON.stringify(await run.protection()));
  });
}

/** The pending-values case: a `$` token on a report-only server, `platform` on a traced one, and the settings reply after `pause`. */
async function pendingRun(t: TestContext, pause: number) {
  const token = 'test-value-0102$sigil';
  const reported = [{ name: 'svc', status: 'failed', transport: 'http', scope: 'local', source: 'local',
    config: { type: 'http', url: 'https://pending.example.invalid/mcp', headers: { Authorization: `Bearer ${token}` } } },
  { name: 'team', status: 'failed', transport: 'http', scope: 'user', source: 'user', config: TEAM }];
  const status = { type: 'control_response', response: { subtype: 'success', request_id: 'recorded-status-0', response: { mcpServers: reported } } };
  const received: Buffer[] = [];
  const diagnostics: Diagnostic[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE], mcp_status: [status], get_settings: [SETTINGS] },
    steps: [{ awaitControl: 'get_settings' }, { pause }, { respond: 'get_settings' }] }, { limits: { credentialReadMs: 1_500 },
    stderr: (chunk) => { received.push(Buffer.from(chunk)); }, onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic as Diagnostic); } });
  await mkdir(join(peer.directory, 'project', '.git'), { recursive: true });
  await mkdir(join(peer.directory, 'project', 'app'), { recursive: true });
  const root = await realpath(join(peer.directory, 'project'));
  await writeFiles(peer.directory, { '.claude/.claude.json': { mcpServers: { team: TEAM },
    projects: { [root]: { mcpServers: { svc: reported[0]!.config } } } } });
  const executable = join(peer.directory, 'claude');
  const line = (label: string) => `${label}: ${token} for platform end\n`;
  await writeFile(executable, (await readFile(executable, 'utf8')).replace('function session() {', `function session() { process.stderr.write(${
    JSON.stringify(line('start'))}); setTimeout(() => process.stderr.write(${JSON.stringify(line('later'))}), 5_000);`));
  const text = () => Buffer.concat(received).toString('utf8');
  const session = await peer.session(undefined, join(root, 'app'));
  await until(() => text().includes('later:'), 15_000);
  await session.close({ reason: 'shutdown' });
  const reasons = ((await peer.instance.checkReadiness()).diagnostics.data as { outputProtection?: { reasonCodes?: string[] } }).outputProtection?.reasonCodes;
  return { text: text(), line, pending: diagnostics.filter((entry) => entry.reasonCode === PENDING).length, reasons };
}

test('a reply value its definition decides, the settings reply after the deadline: the files already read decide it, so it is masked and nothing waits', {
  timeout: 60_000 }, async (t) => {
  // `$` leaves the reported token to its server's definition, which the files read before Claude started already show is absent: it
  // is read as the report gives it the moment the status reply arrives. The traced server shows `platform` is ordinary.
  const run = await pendingRun(t, 3_000);
  assert.equal(run.text, `start: ${PLACEHOLDER} for platform end\nlater: ${PLACEHOLDER} for platform end\n`);
  assert.equal(run.pending, 0);
  assert.ok(!run.reasons?.includes(PENDING), JSON.stringify(run.reasons));
});

test('the same reply, its full read ending before the deadline: nothing is pending as the hold is released', { timeout: 60_000 }, async (t) => {
  const run = await pendingRun(t, 0);
  assert.equal(run.text, `start: ${PLACEHOLDER} for platform end\nlater: ${PLACEHOLDER} for platform end\n`);
  assert.equal(run.pending, 0);
  assert.ok(!run.reasons?.includes(PENDING), JSON.stringify(run.reasons));
});

test('a settings reply that arrives before a withheld status is learned at once: its effective credentials are masked at the deadline', { timeout: 60_000 }, async (t) => {
  // A managed drop-in's token and a managed server's header, which no file the provider reads holds: only Claude's settings name them.
  const [token, managed] = ['test-value-0106-auth-token', 'test-value-0107-managed-header'];
  const settings = { type: 'control_response', response: { subtype: 'success', request_id: 'recorded-settings-0', response: {
    effective: { env: { ANTHROPIC_AUTH_TOKEN: token }, managedMcpServers: { corp: { type: 'http', url: 'https://corp.example.invalid/mcp',
      headers: { Authorization: `Bearer ${managed}` } } } }, sources: [] } } };
  const run = await scripted(t, { responses: { initialize: [INITIALIZE], get_settings: [settings], mcp_status: [STATUS] }, steps: WITHHELD('mcp_status') },
    `process.stderr.write(${JSON.stringify(`startup: ${token} ${managed} end\n`)});`);
  await run.opened;
  assert.equal(run.text(), `startup: ${PLACEHOLDER} ${PLACEHOLDER} end\n`);
});

test('a child that exits before it answers, writing nothing: its release is recorded as an exit; a start that spawns no child records none', { timeout: 60_000 }, async (t) => {
  const run = await scripted(t, { responses: { initialize: [INITIALIZE] }, steps: [] }, 'process.exit(3);');
  assert.equal(await run.opened, false);
  await until(() => run.diagnostics.some((entry) => entry.reasonCode === UNREPORTED));
  assert.deepEqual(run.diagnostics.filter((entry) => entry.reasonCode === UNREPORTED).map((entry) => entry.outcome), ['exited']);
  assert.ok((await run.reasons())?.includes(UNREPORTED));
  const missing = await scripted(t, { responses: { initialize: [INITIALIZE] }, steps: [] }, '', () => ({}),
    { pathToClaudeCodeExecutable: join(await realpath(await temporaryDirectory(t)), 'no-such-claude') });
  assert.equal(await missing.opened, false);
  assert.ok(!missing.diagnostics.some((entry) => entry.reasonCode === UNREPORTED), JSON.stringify(missing.diagnostics));
});

test('a config-less reply whose definition lookup still waits as the hold is released: the fields are reported unavailable', { timeout: 60_000 }, async (t) => {
  const reply = { type: 'control_response', response: { subtype: 'success', request_id: 'recorded-status-0',
    response: { mcpServers: [{ name: 'ws', status: 'connected', transport: 'ws', scope: 'user', source: 'user' }] } } };
  const run = await scripted(t, { responses: { initialize: [INITIALIZE], mcp_status: [reply], get_settings: [SETTINGS] }, steps: WITHHELD('get_settings') },
    'process.stderr.write("startup: fields end\\n");');
  await run.opened;
  assert.ok(run.diagnostics.some((entry) => entry.reasonCode === 'claude_code_mcp_fields_unreported'), JSON.stringify(run.diagnostics.map((entry) => entry.reasonCode)));
  assert.ok((await run.reasons())?.includes('claude_code_mcp_fields_unreported'));
});
