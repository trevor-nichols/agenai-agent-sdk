// ------------------------------------------------------------------------------------------------
//                replayHost.test.ts - A replay never depends on the host outside its throwaway home (checklist 12)
// ------------------------------------------------------------------------------------------------
// support/hostFault.ts is imported first, so it is the host beneath the replay's own view
// (support/replayHost.ts). A host failing a read of a cloud session's token file after Claude's
// handshake made the provider rightly report its configuration untraced in that run alone, one entry
// more than its twin (round 8's `image-turn` and `interrupt` failures); a replay now reads none of those
// paths from the host.

import './support/hostFault.js';

import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { credentialFailures } from './support/credentialCompare.js';
import { closeUnended } from './support/credentialRuns.js';
import { armHostFault, host } from './support/hostFault.js';
import { positions } from './support/plant.js';
import { replayProgram } from './support/program.js';
import { replayFixture } from './support/replay.js';
import { CREDENTIAL_ROUTES, credentialOf } from './support/routes.js';
import { schemaContainers } from './support/schemaLiterals.js';

test('a host that fails a cloud session token file\'s read after the handshake changes nothing in a replay, which reads none of them', { timeout: 120_000 }, async () => {
  const fixture = loadClaudeCodeFixture('image-turn');
  const program = replayProgram(fixture);
  const position = positions(fixture, schemaContainers(), false).find((entry) => entry.label === 'stream_event/|message.event.content_block.thinking')!;
  const route = CREDENTIAL_ROUTES.find((entry) => entry.name === 'MCP header scheme token')!;
  const [credential, twin] = credentialOf(route);
  host.reads = 0;
  const run = async (value: string, options: object, faulty: boolean) => {
    const planted = position.plant(value, 'middle');
    return replayFixture(planted, options, { program, ...closeUnended(fixture, planted),
      holdReads: (action) => { if (faulty && action === 'initializationResult') armHostFault('/home/claude/.claude/remote/.oauth_token'); return undefined; } });
  };
  const callbacks: string[] = [];
  const planted = await run(credential, { ...route.options(credential), displayPolicy: (value: string) => { callbacks.push(value); return value; } }, true);
  armHostFault(undefined);
  const ordinary = await run(twin, route.options(credential), false);
  const baseline = await run(twin, {}, false);
  assert.deepEqual(credentialFailures('image-turn thinking at middle', { credential: [credential, twin], protectedValues: [credential], planted, ordinary,
    baseline, callbacks }), []);
  assert.equal(host.reads, 0, 'no read of those paths reached the host');
});

const registrationPaths = join('controls', 'registrationPaths.ts');
const commandAlias = "requireSource(target === path || (path.startsWith('/bin/') && target === '/usr' + path));";

function hostPaths(file: string, source: string) {
  // commandIdentity compares the resolved executable with its /bin alias. Only this comparison
  // uses /usr as a string prefix. Keep scanning all other occurrences, including in the same file.
  const scanned = file === registrationPaths ? source.replace(commandAlias, '') : source;
  const absolute = /['"`](\/(?:home|etc|Library|var|opt|usr|run|proc|private|System|Users|tmp|srv|mnt)(?:\/[^'"`$]*)?)['"`]/gu;
  return [...scanned.matchAll(absolute)].map(match => match[1]!);
}

test('the command alias comparison does not exempt reads of /usr or its descendants', () => {
  const source = [commandAlias, "lstatSync('/usr');", "readFile('/usr/local/config');"].join('\n');
  assert.deepEqual(hostPaths(registrationPaths, source), ['/usr', '/usr/local/config']);
  assert.deepEqual(hostPaths(registrationPaths, commandAlias.replace("'/usr'", "realpathSync('/usr')")), ['/usr']);
  assert.deepEqual(hostPaths('other.ts', commandAlias), ['/usr']);
});

test('every absolute host path the provider\'s source reads is one the replay fixes as absent', async () => {
  const { REPLAY_HOST_PATHS } = await import('./support/replayHost.js');
  const root = new URL('../src/node/', import.meta.url).pathname;
  const files = (await readdir(root, { recursive: true })).filter((file) => file.endsWith('.ts'));
  // Not inputs of a replay's output: the login flow's `/usr/bin/env`, a program it runs, and Linux's process table, read only to end
  // Claude Code's own process group.
  const EXECUTED = new Set(['/usr/bin/env', '/proc']);
  const found = (await Promise.all(files.map(async (file) => hostPaths(file, await readFile(join(root, file), 'utf8'))
    .map((path) => `${file}: ${path}`)))).flat();
  const uncovered = found.filter((entry) => {
    const path = entry.slice(entry.indexOf(': ') + 2);
    return !EXECUTED.has(path) && !REPLAY_HOST_PATHS.some((covered) => path === covered || path.startsWith(`${covered}/`));
  });
  assert.ok(found.length >= 3, 'the scan finds the paths it covers');
  assert.deepEqual(uncovered, [], 'map these in support/replayHost.ts');
});
