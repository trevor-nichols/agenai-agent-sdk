// ------------------------------------------------------------------------------------------------
//                credentialReportAuthority.test.ts - Claude Code's own report settles what its startup stderr may show
// ------------------------------------------------------------------------------------------------
// Claude's `mcpServerStatus()` report names every MCP server it loaded, resolved. A Claude Code process that loads MCP servers
// (a session, a native read) holds its stderr from spawn until that report settles, then releases it through the guard with
// what the report taught: a server only the report names (here a local server Claude keyed by the repository root, which the
// provider's own reading of the files misses) is masked on stderr Claude wrote before the handshake. A report that fails, or
// held stderr past its bound, is released with what is known and reported as incomplete output protection.

import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { ambientTurn, assistantText, PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { INITIALIZE, openRealPeer, until, type ScriptedClaudeCodePeerStep } from './support/realPeer.js';
import { FAILED_STATUS, sdkSpellings } from './support/tokenRequestStores.js';

const ID = 'report client+1';
const SECRET = 'test-value-0060+/ =%&é-report';
const HEADER = 'test-value-0061-report-header';
const KNOWN = 'test-value-0062-known-header';
const UNREPORTED = 'claude_code_mcp_status_unreported';
const EXCEEDED = 'claude_code_stderr_hold_exceeded';
const DEFINITION = { type: 'http', url: 'https://svc.example.invalid/mcp', headers: { Authorization: `Bearer ${HEADER}` }, oauth: { clientId: ID } };
const KNOWN_SERVER = { type: 'http', url: 'https://known.example.invalid/mcp', headers: { Authorization: `Bearer ${KNOWN}` } };
const STATUS = (servers: readonly unknown[]) => ({ type: 'control_response', response: { subtype: 'success', request_id: 'recorded-status-0',
  response: { mcpServers: servers } } });
const FAILED = { type: 'control_response', response: { subtype: 'error', request_id: 'recorded-status-0', error: 'Claude Code did not answer.' } };
const REPORTED = { name: 'svc', status: 'failed', scope: 'local', config: DEFINITION };

/** A repository whose root's local scope defines `svc`, the session opening in its `app` directory; a user server the files show. */
async function files(home: string): Promise<string> {
  await mkdir(join(home, 'project', '.git'), { recursive: true });
  await mkdir(join(home, 'project', 'app'), { recursive: true });
  const root = await realpath(join(home, 'project'));
  await writeFiles(home, {
    '.claude/.credentials.json': { mcpOAuthClientConfig: { 'svc|0123456789abcdef': { clientSecret: SECRET } } },
    '.claude/.claude.json': { mcpServers: { known: KNOWN_SERVER }, projects: { [root]: { mcpServers: { svc: DEFINITION } } } },
  });
  return join(root, 'app');
}

/** A session over the real SDK and a scripted peer that writes `stderr` before it answers `initialize`. */
async function stderrSession(t: TestContext, status: unknown, stderr: string, steps: readonly ScriptedClaudeCodePeerStep[] = [], limits = {}) {
  const received: Buffer[] = [];
  const diagnostics: string[] = [];
  const details: { reasonCode: string; outcome?: string }[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE], mcp_status: [status] }, steps }, {
    stderr: (chunk) => { received.push(Buffer.from(chunk)); }, limits,
    onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic.reasonCode); details.push(diagnostic as { reasonCode: string; outcome?: string }); } });
  const cwd = await files(peer.directory);
  const executable = join(peer.directory, 'claude');
  const source = await readFile(executable, 'utf8');
  const anchor = 'function session() {';
  assert.equal(source.split(anchor).length, 2);
  await writeFile(executable, source.replace(anchor, `${anchor} process.stderr.write(${JSON.stringify(stderr)});`));
  const text = () => Buffer.concat(received).toString('utf8');
  return { peer, cwd, text, diagnostics, details, received };
}

const protection = async (peer: Awaited<ReturnType<typeof openRealPeer>>) =>
  ((await peer.instance.checkReadiness()).diagnostics.data as { outputProtection?: unknown }).outputProtection;

test('a server only Claude\'s report names is masked on the stderr Claude wrote before the handshake, its header and its Basic', { timeout: 60_000 }, async (t) => {
  const { basic } = await sdkSpellings(ID, SECRET);
  const run = await stderrSession(t, STATUS([REPORTED]), `startup: ${HEADER} ${basic!} | ${ID} end\n`);
  const session = await run.peer.session(undefined, run.cwd);
  await session.close({ reason: 'shutdown' });
  await until(() => run.text().includes('\n'));
  assert.equal(run.text(), `startup: ${PLACEHOLDER} ${PLACEHOLDER} | ${ID} end\n`);
  assert.ok(!run.diagnostics.includes(UNREPORTED));
});

test('a report that fails releases the held stderr with what the files show, and output protection is reported incomplete', { timeout: 60_000 }, async (t) => {
  // The files show the user server's header, not the local server Claude keyed by the repository root: only its report could.
  const run = await stderrSession(t, FAILED, `startup: ${KNOWN} | ${HEADER} end\n`);
  const session = await run.peer.session(undefined, run.cwd);
  await session.close({ reason: 'shutdown' });
  await until(() => run.text().includes('\n'));
  assert.equal(run.text(), `startup: ${PLACEHOLDER} | ${HEADER} end\n`);
  assert.equal(run.diagnostics.filter((code) => code === UNREPORTED).length, 1);
  assert.deepEqual(await protection(run.peer), { status: 'incomplete', reasonCode: UNREPORTED, reasonCodes: [UNREPORTED] });
});

test('held stderr reaching its bound is released while Claude\'s status reply still waits, unaltered, and output protection is reported incomplete', { timeout: 60_000 }, async (t) => {
  const bytes = 'x'.repeat(1024 * 1024 + 4096);
  // The peer holds its status reply until the test, having seen every byte reach the observer, lets it answer.
  const signal = join(await realpath(await temporaryDirectory(t)), 'delivered');
  const run = await stderrSession(t, STATUS([]), bytes, [{ awaitControl: 'mcp_status' }, { awaitPath: signal }, { respond: 'mcp_status' }], { credentialReadMs: 30_000 });
  const opening = Promise.resolve(run.peer.session(undefined, run.cwd));
  await until(() => run.text().length === bytes.length);
  await writeFile(signal, '');
  const session = await opening;
  await session.close({ reason: 'shutdown' });
  assert.equal(run.text(), bytes);
  assert.equal(run.diagnostics.filter((code) => code === EXCEEDED).length, 1);
  // Released with Claude's status still pending: that is recorded too, though the status answered afterwards.
  assert.deepEqual(run.details.filter((entry) => entry.reasonCode === UNREPORTED).map((entry) => entry.outcome), ['pending']);
  assert.deepEqual(await protection(run.peer), { status: 'incomplete', reasonCode: EXCEEDED, reasonCodes: [EXCEEDED, UNREPORTED] });
});

test('a native read holds its stderr until its own report: a server only that report names is masked', { timeout: 60_000 }, async (t) => {
  const { basic } = await sdkSpellings(ID, SECRET);
  const run = await stderrSession(t, STATUS([REPORTED]), `catalog: ${HEADER} ${basic!} end\n`);
  await run.peer.instance.configuration!.listConfiguration();
  await until(() => run.text().includes('\n'));
  assert.equal(run.text().split('\n')[0], `catalog: ${PLACEHOLDER} ${PLACEHOLDER} end`);
  assert.ok(!run.diagnostics.includes(UNREPORTED));
});

test('a fresh turn after a failed status read goes on, reports output protection incomplete, and masks what the files show', { timeout: 60_000 }, async (t) => {
  const home = await realpath(await temporaryDirectory(t));
  await writeFiles(home, { '.claude/.claude.json': { mcpServers: { known: KNOWN_SERVER } } });
  const run = await ambientTurn(t, `turn: ${KNOWN} end`, home, {}, {}, {}, {}, { sdk: FAILED_STATUS });
  assert.equal(assistantText(run.text), `turn: ${PLACEHOLDER} end`);
  assert.ok(run.warnings.includes(UNREPORTED), JSON.stringify(run.warnings));
  assert.deepEqual([run.protection, run.reasonCode], ['incomplete', UNREPORTED]);
  assert.equal(run.diagnostics.filter((entry) => (entry as { reasonCode?: string }).reasonCode === UNREPORTED).length, 1);
});
