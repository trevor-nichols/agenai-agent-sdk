// ------------------------------------------------------------------------------------------------
//                credentialReportWaits.test.ts - What waits as held stderr is released after the status reply
// ------------------------------------------------------------------------------------------------
// The status reply arrives first and the settings reply after the wait for the report has ended. Before any file read, a non-empty
// value the reply carries that only a definition can judge (here, under an ordinary header name) waits, and the release reports it;
// an empty header leaves nothing waiting. A stdio server's `env`, which Claude never reports and no definition supplies, is reported
// unavailable at the release.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { arrive } from './support/arrivalOrders.js';
import { INITIALIZE } from './support/realPeer.js';
import { reply, scripted, WITHHELD } from './support/reportPeer.js';

const PENDING = 'claude_code_mcp_values_pending';
const FIELDS = 'claude_code_mcp_fields_unreported';
const SETTINGS = reply('recorded-settings-0', { effective: {}, sources: [] });

/** A session whose status reply reports `config` for a local-scope server no file the provider reads defines, the settings reply after the wait. */
async function statusFirst(t: TestContext, config: Record<string, unknown>, transport = 'http') {
  const status = reply('recorded-status-0', { mcpServers: [{ name: 'svc', status: 'failed', transport, scope: 'local', source: 'local', config }] });
  const run = await scripted(t, { responses: { initialize: [INITIALIZE], mcp_status: [status], get_settings: [SETTINGS] },
    steps: transport === 'stdio' ? WITHHELD('get_settings') : [{ awaitControl: 'get_settings' }, { pause: 3_000 }, { respond: 'get_settings' }] },
  'process.stderr.write("startup: waits end\\n");');
  await run.opened;
  return { codes: run.diagnostics.map((entry) => entry.reasonCode), reasons: await run.reasons() };
}

/** The status reply alone has arrived, no file read yet, as the hold is released (tests/support/arrivalOrders.ts). */
const beforeFiles = (t: TestContext, headers: Record<string, string>) => arrive(t, ['S'], 1, { plugins: false, status: [{ name: 'svc', status: 'failed',
  transport: 'http', scope: 'local', source: 'local', config: { type: 'http', url: 'https://waits.example.invalid/mcp', headers } }] });

test('before any file read, an empty Authorization beside a non-empty header the reply cannot judge: the release reports a value still waiting', {
  timeout: 60_000 }, async (t) => {
  assert.equal((await beforeFiles(t, { Authorization: '', 'X-Trace': 'test-value-0114-trace' })).pending, true);
});

test('a file pass alone, before either reply: what the settings reply decides waits, and the release reports it', { timeout: 60_000 }, async (t) => {
  assert.equal((await arrive(t, ['F'], 1, { plugins: false })).pending, true);
});

test('before any file read, the plugins Claude\'s init names: what their manifests decide waits, and the release reports it', { timeout: 60_000 }, async (t) => {
  assert.equal((await arrive(t, ['S'], 1, { status: [] })).pending, true);
});

for (const [label, headers] of [['an empty Authorization alone', { Authorization: '' }], ['an empty Authorization beside an empty ordinary header',
  { Authorization: '', 'X-Trace': '' }]] as const) {
  test(`before any file read, ${label}: the release reports nothing waiting`, { timeout: 60_000 }, async (t) => {
    assert.equal((await beforeFiles(t, headers)).pending, false);
  });
}

test('before any file read, a stdio server whose env Claude never reports: the release reports the fields unavailable', { timeout: 60_000 }, async (t) => {
  const run = await arrive(t, ['S'], 1, { plugins: false, status: [{ name: 'svc', status: 'failed', transport: 'stdio', scope: 'local', source: 'local',
    config: { type: 'stdio', command: '/bin/svc-mcp', args: ['--serve'] } }] });
  assert.equal(run.fields, true);
});

test('the same stdio server, the read ended before the release: its end, not a wait, settles the fields, and the release reports nothing waiting', {
  timeout: 60_000 }, async (t) => {
  // Status, then settings (whose pass is the last, with both replies), then that pass let go: the read ends before the release.
  const run = await arrive(t, ['S', 'T', 'F'], 3, { plugins: false, status: [{ name: 'svc', status: 'failed', transport: 'stdio', scope: 'local',
    source: 'local', config: { type: 'stdio', command: '/bin/svc-mcp', args: ['--serve'] } }] });
  assert.deepEqual({ pending: run.pending, fields: run.fields }, { pending: false, fields: false });
});

for (const [label, headers] of [['an empty Authorization alone', { Authorization: '' }], ['an empty Authorization beside an empty ordinary header', { Authorization: '', 'X-Trace': '' }]] as const) {
  test(`${label}: nothing waits, and the release reports no waiting value`, { timeout: 60_000 }, async (t) => {
    const run = await statusFirst(t, { type: 'http', url: 'https://waits.example.invalid/mcp', headers });
    assert.ok(!run.codes.includes(PENDING), JSON.stringify(run.codes));
    assert.ok(!run.reasons?.includes(PENDING), JSON.stringify(run.reasons));
  });
}

test('a stdio server whose env Claude never reports and no file defines: the release reports the fields unavailable', { timeout: 60_000 }, async (t) => {
  const run = await statusFirst(t, { type: 'stdio', command: '/bin/svc-mcp', args: ['--serve'] }, 'stdio');
  assert.ok(run.codes.includes(FIELDS), JSON.stringify(run.codes));
  assert.ok(run.reasons?.includes(FIELDS), JSON.stringify(run.reasons));
});

// A store the settings reply names (Azure's federated token file, a credential source in both releases' records) is a read the
// settings reply selects: until it is read, what it holds waits, however the settings value spells its path. The files before
// the settings reply are read first; the pass the settings reply starts is held until the second F.
const FEDERATED = 'test-value-0129-federated';
for (const spelling of ['absolute', 'relative'] as const) {
  for (const read of [false, true]) {
    test(`the settings reply naming AZURE_FEDERATED_TOKEN_FILE (${spelling}), the hold released ${read ? 'after' : 'before'} that file is read: ${read
      ? 'nothing waits' : 'the release reports a value waiting'}`, { timeout: 60_000 }, async (t) => {
      const run = await arrive(t, read ? ['F', 'T', 'F'] : ['F', 'T'], read ? 3 : 2, { plugins: false, files: () => ({ 'work/azure/federated-token': FEDERATED }),
        settings: (home) => ({ effective: { env: { AZURE_FEDERATED_TOKEN_FILE: spelling === 'relative' ? './azure/federated-token'
          : join(home, 'work', 'azure', 'federated-token') } } }) });
      assert.equal(run.pending, !read);
    });
  }
}

test('a settings value spelling the same relative path, which no store reads: released before the settings reply\'s pass, nothing waits', {
  timeout: 60_000 }, async (t) => {
  const run = await arrive(t, ['F', 'T'], 2, { plugins: false, files: () => ({ 'work/azure/federated-token': FEDERATED }),
    settings: () => ({ effective: { env: { NOTES_FILE: './azure/federated-token' } } }) });
  assert.equal(run.pending, false);
});
