// ------------------------------------------------------------------------------------------------
//                configurationReadGuard.test.ts - What the reads learn, and when, is the base's, with every parse memoized
// ------------------------------------------------------------------------------------------------
// One process's reader over a real record and guard (no session), with the instance's parsed documents: two report reads that
// overlap each keep hearing what the record adds, whichever ends first, so a value the later pass reads is learned while that pass
// still waits on a plugin; what a file decides is learned before any other turn of the event loop runs after it arrives (where
// Claude's next frame would be handled); a plugin's servers replaced between a pass's two looks at them (renamed into place, or
// rewritten at the same length) are read again at the second look; and a marketplace entry that is the plugin's whole manifest,
// rewritten before the inventory reads it, is read again there. Each scenario's every file call, pass, classification and learn
// is traced in order and held to the base's (observedReads.ts). The turn output a session publishes is in
// tests/configurationReadOutput.test.ts. Fake values only.

import assert from 'node:assert/strict';
import { renameSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import { claudeCodeReportRead } from '../src/node/reportLearning.js';
import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { expectBase, observeReads } from './support/observedReads.js';
import { observedPlace, observedProcess, replies } from './support/observedProcess.js';

const VALUE = 'test-value-0310-global-env';
const said = (value: string) => `said ${value} and westward`;
const HOOKS = { status: () => undefined, waiting: () => undefined, read: () => undefined };
const nothing = () => undefined;

for (const ending of ['first', 'second'] as const) {
  test(`two overlapping report reads, the ${ending} ending first: the other still hears what the record adds, and a value its pass reads is learned while that pass waits`, {
    timeout: 30_000 }, async (t) => {
    const root = await temporaryDirectory(t);
    const vault = join(root, 'plugins', 'vault');
    await writeFiles(root, { '.claude/.claude.json': {}, 'work/README.md': 'The session\'s folder.\n', 'plugins/vault/.claude-plugin/plugin.json': { name: 'vault' } });
    const observe = await observeReads(t, root);
    const reader = observedProcess(observe, root, { plugins: [['vault', vault]] });
    const reads = [replies(), replies()] as const;
    const running = reads.map((read) => claudeCodeReportRead(() => read.query, reader.inputs, HOOKS)(nothing, nothing, reader.learn));
    // Both reads' first passes read the files as they are, with no value yet.
    await Promise.all(reader.passes);
    await observe.quiet();
    const [ends, stays] = ending === 'first' ? [0, 1] : [1, 0];
    observe.step(`read ${ends + 1} ends`);
    reads[ends].status();
    reads[ends].settings();
    await running[ends];
    await observe.quiet();
    observe.step('the global configuration gains a value; the other read\'s settings reply, its pass held at the plugin');
    await writeFile(join(root, '.claude', '.claude.json'), JSON.stringify({ env: { FILE_ONLY_TOKEN: VALUE } }));
    observe.hold((call) => call.path.startsWith(vault));
    reads[stays].settings();
    await observe.held();
    const [learned, masked] = [reader.learned.has(VALUE), reader.guard.redact(said(VALUE))];
    observe.note(`ordinary output: ${masked}`);
    observe.step('the plugin read; the status reply');
    observe.release();
    reads[stays].status();
    await running[stays];
    await observe.quiet();
    await expectBase(`overlap-${ending}`, observe.steps);
    assert.ok(learned, 'learned before the pass ends');
    assert.equal(masked, said(PLACEHOLDER), 'ordinary output already masks it');
  });
}

test('a value a file decides reaches the guard before any other turn of the event loop runs after that file arrives', { timeout: 30_000 }, async (t) => {
  const root = await temporaryDirectory(t);
  await writeFiles(root, { '.claude/.claude.json': {}, 'work/README.md': 'The session\'s folder.\n' });
  const observe = await observeReads(t, root);
  const reader = observedProcess(observe, root);
  // Told of each result before the report read is, this looks once the turn of the event loop the result arrived in is over: where
  // an I/O callback (the next frame Claude writes) would be handled.
  let [gained, looked] = [false, undefined as string | undefined];
  reader.inputs.record.listen(() => {
    if (!gained || looked !== undefined) return;
    looked = '';
    setImmediate(() => { looked = reader.guard.redact(said(VALUE)); observe.note(`looked: ${looked}`); });
  });
  const read = replies();
  const running = claudeCodeReportRead(() => read.query, reader.inputs, HOOKS)(nothing, nothing, reader.learn);
  await Promise.all(reader.passes);
  await observe.quiet();
  observe.step('the global configuration gains a value; the settings reply');
  await writeFile(join(root, '.claude', '.claude.json'), JSON.stringify({ env: { FILE_ONLY_TOKEN: VALUE } }));
  gained = true;
  read.settings();
  await reader.passes[1];
  await observe.quiet();
  const seen = looked;
  observe.step('the status reply');
  read.status();
  await running;
  await observe.quiet();
  await expectBase('next-turn', observe.steps);
  assert.equal(seen, said(PLACEHOLDER));
});

/** A plugin `.mcp.json` whose stdio server takes `token` in its `env`. */
const servers = (token: string) => JSON.stringify({ mcpServers: { svc: { command: 'vault-mcp', env: { API_TOKEN: token } } } });
const [FIRST, SECOND] = ['test-value-0301-first-one', 'test-value-0302-second-tw'];

for (const replacement of ['renamed', 'rewritten'] as const) {
  test(`a plugin's servers replaced between a pass's two looks at them (${replacement === 'renamed' ? 'renamed into place' : 'rewritten in place at the same length'}): what the second look finds is learned`, {
    timeout: 30_000 }, async (t) => {
    assert.equal(FIRST.length, SECOND.length);
    const root = await temporaryDirectory(t);
    const vault = join(root, 'plugins', 'vault');
    const file = join(vault, '.mcp.json');
    await writeFiles(root, { 'work/README.md': 'The session\'s folder.\n', 'plugins/vault/.claude-plugin/plugin.json': { name: 'vault' }, 'plugins/vault/.mcp.json': servers(FIRST) });
    let looks = 0;
    // As the first look's handle closes, before that look's reader goes on, the file is replaced.
    const observe = await observeReads(t, root, { settled: ({ call, path }) => {
      if (call !== 'handle.close' || path !== file || ++looks !== 1) return;
      if (replacement === 'renamed') {
        writeFileSync(`${file}.next`, servers(SECOND));
        renameSync(`${file}.next`, file);
      } else {
        writeFileSync(file, servers(SECOND));
      }
    } });
    const reader = observedProcess(observe, root, { plugins: [['vault', vault]] });
    await reader.readFiles();
    await observe.quiet();
    await expectBase(`mcp-${replacement}`, observe.steps);
    assert.ok(reader.learned.has(SECOND), 'the server the inventory read is learned');
    assert.equal(looks, 2, 'each look read the file');
  });
}

test('a marketplace entry that is the plugin\'s whole manifest, rewritten before the inventory reads it: the inventory\'s reading is learned', { timeout: 30_000 }, async (t) => {
  const root = await temporaryDirectory(t);
  const [market, plugin] = [join(root, 'market'), join(root, '.claude', 'plugins', 'cache', 'market', 'vault', '1.0.0')];
  const manifest = join(market, '.claude-plugin', 'marketplace.json');
  const entry = (token: string) => ({ name: 'market', owner: { name: 'Example' }, plugins: [{ name: 'vault', source: './vault', strict: false,
    mcpServers: { svc: { command: 'vault-mcp', env: { API_TOKEN: token } } } }] });
  await writeFiles(root, {
    'work/README.md': 'The session\'s folder.\n',
    '.claude/plugins/known_marketplaces.json': { market: { source: { source: 'directory', path: market }, installLocation: market } },
    'market/.claude-plugin/marketplace.json': entry(FIRST),
    '.claude/plugins/installed_plugins.json': { version: 2, plugins: { 'vault@market': [{ scope: 'user', installPath: plugin, version: '1.0.0' }] } },
    '.claude/plugins/cache/market/vault/1.0.0/.mcp.json': {},
  });
  let looks = 0;
  // As the plugin's .mcp.json is first read (for its untraced sources), the entry's token is rewritten, at the same length.
  const observe = await observeReads(t, root, { settled: ({ call, path }) => {
    if (call === 'handle.close' && path === join(plugin, '.mcp.json') && ++looks === 1) writeFileSync(manifest, JSON.stringify(entry(SECOND)));
  } });
  const reader = observedProcess(observe, root, { plugins: [['vault', plugin]] });
  // Claude's status reports the server's command and leaves its env out.
  const report = { servers: [{ name: 'plugin:vault:svc', status: 'failed', scope: 'dynamic', source: 'plugin', config: { type: 'stdio', command: 'vault-mcp' } }] };
  const values = await reader.inputs.record.record(() => claudeCodeReportedCredentials(report as never, { ...observedPlace(root), plugins: [['vault', plugin]] }));
  reader.learn(values);
  await observe.quiet();
  const masked = reader.guard.redact(said(SECOND));
  observe.note(`ordinary output: ${masked}`);
  await expectBase('marketplace-inline', observe.steps);
  assert.ok(looks > 1, 'a later look read the plugin\'s servers again');
  assert.equal(masked, said(PLACEHOLDER), 'the inventory\'s reading of the entry is masked');
});
