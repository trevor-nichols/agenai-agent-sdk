// ------------------------------------------------------------------------------------------------
//    credentialReleaseClassification.test.ts - Every release of held stderr classifies the record first
// ------------------------------------------------------------------------------------------------
// Public entry points (a native catalog read, a session's opening) over the real SDK and a scripted Claude that writes a line to
// stderr before its handshake. The provider's read before Claude starts has read the global configuration, whose `env` holds a
// literal credential, and is still waiting on a slow plugin tree (tests/support/heldPaths.ts): nothing has returned its values and
// no report reader has started. However the held line leaves (Claude exiting, the opening cancelled, the hold's bound reached), it
// leaves with the literal masked and its ordinary suffix as written; an ordinary line leaves as written.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { parseAgentSessionId } from '@agen-ai/agent-protocol';

import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { plugin } from './support/arrivalOrders.js';
import { sessionConfiguration } from './support/harness.js';
import { holdPaths } from './support/heldPaths.js';
import { INITIALIZE, openRealPeer, until, type ScriptedClaudeCodePeer } from './support/realPeer.js';
import { CLAUDE_CODE_HELD_STDERR_MAX_BYTES } from '../src/node/diagnostics.js';

const FILE_ONLY = 'test-value-0150-file-only';
const LINE = `startup: ${FILE_ONLY} westward end\n`;
const MASKED = `startup: ${PLACEHOLDER} westward end\n`;

/**
 * An instance over a scripted Claude that runs `onStart` (Node, `fs` in scope) before anything else, with the global configuration's
 * env literal and an installed plugin whose tree the provider's reads wait on.
 */
async function started(t: TestContext, onStart: string, peer: ScriptedClaudeCodePeer = { responses: {}, steps: [] }) {
  const received: Buffer[] = [];
  const run = await openRealPeer(t, peer, { limits: { credentialReadMs: 300 }, stderr: (chunk) => { received.push(Buffer.from(chunk)); } });
  const tree = join(run.directory, 'plugins');
  await writeFiles(run.directory, { '.claude/.claude.json': { env: { FILE_ONLY_TOKEN: FILE_ONLY } },
    '.claude/plugins/installed_plugins.json': { version: 2, plugins: { 'vault@local': [{ scope: 'user', installPath: join(tree, 'vault') }] } },
    'plugins/vault/.claude-plugin/plugin.json': plugin('vault', true) });
  const held = holdPaths(t, (path) => path.startsWith(tree));
  const executable = join(run.directory, 'claude');
  await writeFile(executable, (await readFile(executable, 'utf8')).replace('function session() {', `function session() { ${onStart}`));
  return { ...run, held, text: () => Buffer.concat(received).toString('utf8') };
}

const catalog = (run: Awaited<ReturnType<typeof started>>) => Promise.resolve(run.instance.configuration!.listConfiguration());

test('a native catalog read whose Claude exits during initialization, the inventory still outstanding: its line leaves with the global env literal masked', {
  timeout: 60_000 }, async (t) => {
  const run = await started(t, `fs.writeSync(2, ${JSON.stringify(LINE)}); process.exit(3);`);
  await assert.rejects(catalog(run));
  assert.equal(run.held.reached(), true, 'the read before Claude starts was waiting on the plugin tree');
  assert.equal(run.text(), MASKED);
});

test('a session whose Claude exits during initialization, the inventory still outstanding: its line leaves with the global env literal masked', {
  timeout: 60_000 }, async (t) => {
  const run = await started(t, `fs.writeSync(2, ${JSON.stringify(LINE)}); process.exit(3);`);
  await assert.rejects(Promise.resolve(run.session()));
  assert.equal(run.held.reached(), true, 'the read before Claude starts was waiting on the plugin tree');
  assert.equal(run.text(), MASKED);
});

test('a session opening cancelled while Claude initializes, the inventory still outstanding: its line leaves with the global env literal masked', {
  timeout: 60_000 }, async (t) => {
  const run = await started(t, '');
  const marker = join(run.directory, 'claude-wrote-its-line');
  const executable = join(run.directory, 'claude');
  // Claude writes its line, says so, and stays alive without reading its input: it never answers its handshake.
  await writeFile(executable, (await readFile(executable, 'utf8')).replace('function session() { ', `function session() { fs.writeSync(2, ${
    JSON.stringify(LINE)}); fs.writeFileSync(${JSON.stringify(marker)}, ''); setInterval(() => undefined, 60000); return; `));
  const controller = new AbortController();
  const opening = Promise.resolve(run.instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-release-cancelled'),
    workingDirectory: run.directory, configuration: sessionConfiguration, onBindingCreated: () => undefined, signal: controller.signal } as never));
  await until(() => existsSync(marker), 20_000);
  controller.abort(new Error('cancelled'));
  await assert.rejects(opening);
  assert.equal(run.held.reached(), true, 'the read before Claude starts was waiting on the plugin tree');
  assert.equal(run.text(), MASKED);
});

test('a native catalog read whose Claude reaches the hold\'s bound before its handshake, the inventory still outstanding: the line leaves masked', {
  timeout: 60_000 }, async (t) => {
  const run = await started(t, `fs.writeSync(2, ${JSON.stringify(LINE)} + 'x'.repeat(${CLAUDE_CODE_HELD_STDERR_MAX_BYTES}));`,
    { responses: { initialize: [INITIALIZE] }, steps: [] });
  const read = catalog(run).catch(() => undefined);
  await until(() => run.text().includes(' end'), 20_000);
  assert.equal(run.held.reached(), true, 'the read before Claude starts was waiting on the plugin tree');
  assert.equal(run.text().split('\n')[0], MASKED.trimEnd());
  run.held.release();
  await read;
});

test('a native catalog read whose Claude exits during initialization with an ordinary line: the line leaves as written', { timeout: 60_000 }, async (t) => {
  const run = await started(t, `fs.writeSync(2, 'startup: westward northwest end\\n'); process.exit(3);`);
  await assert.rejects(catalog(run));
  assert.equal(run.text(), 'startup: westward northwest end\n');
});
