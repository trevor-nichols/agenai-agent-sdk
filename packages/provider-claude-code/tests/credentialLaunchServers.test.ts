// ------------------------------------------------------------------------------------------------
//                credentialLaunchServers.test.ts - A process is masked by the MCP definitions and home it was launched with
// ------------------------------------------------------------------------------------------------
// The definitions a launch hands the SDK are its own copy: an application that reuses and changes its server dictionary while the
// session starts changes neither what Claude receives nor what masks Claude's output. A bundle's `${HOME}` is the account home
// Claude runs with when its environment sets none, never the provider's.

import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import test from 'node:test';

import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { holdPaths } from './support/heldPaths.js';
import { INITIALIZE, openRealPeer, until } from './support/realPeer.js';
import { zipArchive } from './support/zip.js';
import { claudeCodeReadBundle } from '../src/node/mcpbBundles.js';

const KEY = 'FAKE-launch-header-value-0001';
const LATER = 'FAKE-later-header-value-0002';

test('the application changes its MCP server dictionary while a session launches: the definitions it handed the launch mask the process', {
  timeout: 60_000 }, async (t) => {
  const servers = { svc: { type: 'http' as const, url: 'https://launch.example.invalid/mcp', headers: { Authorization: `Bearer ${KEY}` } } };
  const received: Buffer[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [] },
    { mcpServers: servers, limits: { credentialReadMs: 10_000 }, stderr: (chunk) => { received.push(Buffer.from(chunk)); } });
  const base = await realpath(peer.directory);
  const work = join(base, 'work');
  await writeFiles(base, { 'work/README.md': 'The session folder.\n' });
  const executable = join(base, 'claude');
  await writeFile(executable, (await readFile(executable, 'utf8')).replace('function session() {', `function session() {
    fs.writeSync(2, ${JSON.stringify(`startup: ${KEY} ${LATER} end\n`)});`));
  const held = holdPaths(t, (path) => path.startsWith(work + sep));
  const opening = Promise.resolve(peer.session('claude-launch', work));
  // The launch has its definitions, and its read before Claude starts waits: the application reuses its dictionary.
  await until(() => held.reached(), 20_000);
  servers.svc.headers.Authorization = `Bearer ${LATER}`;
  held.release();
  const session = await opening;
  const text = () => Buffer.concat(received).toString('utf8');
  await until(() => text().includes('startup:'), 20_000);
  assert.equal(text().split('\n').find((line) => line.startsWith('startup:')), `startup: ${PLACEHOLDER} ${LATER} end`);
  await session.close({ reason: 'shutdown' });
});

test('a bundle manifest names ${HOME} and Claude\'s environment sets none: the account home Claude runs with fills it, not the provider\'s', async (t) => {
  const base = await realpath(await temporaryDirectory(t));
  const account = join(base, 'account');
  const manifest = { manifest_version: '0.3', name: 'tools', version: '1.0.0', description: 'Tools.', author: { name: 'Example' },
    server: { type: 'node', entry_point: 'server/index.js', mcp_config: { command: 'node', args: ['--home=${HOME}', '--documents=${DOCUMENTS}'] } } };
  await writeFile(join(base, 'tools.mcpb'), zipArchive({ 'server/index.js': '', 'manifest.json': JSON.stringify(manifest) }));
  const read = await claudeCodeReadBundle(base, './tools.mcpb', { env: {}, accountHome: account });
  assert.deepEqual(read.server?.definition.args, [`--home=${account}`, `--documents=${join(account, 'Documents')}`]);
});
