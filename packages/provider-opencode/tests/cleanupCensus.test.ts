// ------------------------------------------------------------------------------------------------
//                cleanupCensus.test.ts - Review 43 A (item 7): one owner arms every cleanup deadline and runs every stop listener
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { openCodeSymbolCensus } from './support/symbolCensus.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sources = (directory: string): readonly string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const path = join(directory, entry.name);
  return entry.isDirectory() ? sources(path) : entry.name.endsWith('.ts') ? [path] : [];
});
/** Each source file's code lines, comments left out. */
const code = new Map(sources(join(root, 'src')).map((path) => [relative(root, path),
  readFileSync(path, 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*\*)/u.test(line))] as const));

/** Every timer the source arms, by file, and what it bounds or paces; only the owner arms a cleanup's deadline. */
const TIMERS: Readonly<Record<string, readonly string[]>> = {
  'src/node/cleanupOwner.ts': ['every cleanup attempt\'s deadline', 'what a bounded failure waits on, to that deadline'],
  'src/node/credentialSet.ts': ['a key opening\'s budget', 'the pause before key opening tries again'],
  'src/node/exitGrace.ts': ['how long a failure waits to see its server\'s exit'],
  'src/node/closeReach.ts': ['close\'s pause between two reaches'],
  'src/node/authentication/loginAttempt.ts': ['a login\'s poll interval'],
  'src/node/authentication/loginFlow.ts': ['a login\'s own expiry'],
  'src/node/transport/client.ts': ['a read\'s deadline'],
  'src/node/compaction.ts': ['a compaction\'s turn deadline'],
  'src/node/promptSubmission.ts': ['a prompt whose answer was lost: its wait for OpenCode\'s entry'],
  'src/node/teardown.ts': ["an interrupt caller's wait for the HTTP response or the target's native end"],
  'src/node/versionProbe.ts': ['the version probe\'s timeout', 'its output\'s drain'],
  'src/node/ancestry.ts': ['an ancestry read\'s retry', 'an attribution\'s wait'],
  'src/node/driver.ts': ['a settings read\'s deadline', 'a configuration read\'s deadline', 'an authentication refresh\'s deadline'],
  'src/node/outputHolds.ts': ['a held output\'s lapse'],
  'src/node/readBudget.ts': ['the learning reads\' budget'],
  'src/node/events/stream.ts': ['the event stream\'s silence'],
  'src/node/ingressLedger.ts': ['a wait for ingress evidence'],
  'src/node/nativeProcess.ts': ['a wait for its exit', 'a spawned OpenCode\'s start'],
  'src/node/serverHandshake.ts': ['a wait at most', 'a credential route\'s retry pause'],
  'src/node/settingsJobs.ts': ['the pause between two read-backs of a write OpenCode gave no answer to'],
  'src/testing/index.ts': ['the scripted server\'s start'],
};
/** The stop signals of a cleanup scope, by their declared names: a session's close, the instance's and each server's lifetime, an opening's or a runtime's end, the credential set's disposal. */
const STOP_SCOPES = new Set(['closing', 'lifetime', 'ending', 'disposal']);
/** Every other abort the source makes, by file and controller: deadlines, a reader's or a reservation's end, never a cleanup scope's stop. */
const ABORTS: Readonly<Record<string, readonly string[]>> = {
  'src/node/cleanupOwner.ts': ['expiry'], 'src/node/events/stream.ts': ['controller', 'halted'], 'src/node/transport/client.ts': ['expiry', 'disposed'],
  'src/node/readBudget.ts': ['spent'], 'src/node/ingressQueue.ts': ['pressure'], 'src/node/heldReader.ts': ['ended'], 'src/node/sessionOwner.ts': ['controller', 'controller'],
  'src/node/accountQuotaGuard.ts': ['stopped'], 'src/node/joinedCalls.ts': ['withdrawal'], 'src/node/instanceBoundary.ts': ['withdrawal', 'withdrawal'],
};
/** Each owner built on `createOpenCodeCleanupOwner`, by file. */
const OWNERS: Readonly<Record<string, number>> = {
  'src/node/sessionOwner.ts': 1, 'src/node/driver.ts': 1, 'src/node/adapter.ts': 1, 'src/node/cleanup.ts': 1, 'src/node/nativeServer.ts': 1,
  'src/node/attachedServer.ts': 1, 'src/node/materializationRuntime.ts': 1, 'src/node/credentialSet.ts': 1, 'src/node/serverRegistry.ts': 3,
};
/** The registry's every loop, by its code: the wait for a server's receipts, each server once a drain's look, each work a drain is owed. */
const REGISTRY_LOOPS = [
  'const unkept = async (entry: Entry) => { while (entry.kept.size > 0) await Promise.all([...entry.kept]); };',
  'for (const [record, entry] of records) {',
  'for (const work of owed) {',
];

// By TypeScript's checker (`support/symbolCensus.ts`): an aliased timer or controller is the platform's, whatever its name.
test('nothing but the cleanup owner arms a cleanup deadline: every timer the source arms is the owner\'s or bounds something else, by file', () => {
  const found: Record<string, number> = {};
  for (const { file } of openCodeSymbolCensus().filter(({ kind }) => kind === 'timer')) found[file] = (found[file] ?? 0) + 1;
  assert.deepEqual(found, Object.fromEntries(Object.entries(TIMERS).map(([file, purposes]) => [file, purposes.length])));
});

test('the timer census recognizes a reflected timer with a local callable signature', () => {
  const sites = openCodeSymbolCensus(join(root, 'tests/support/reflectedTimer.ts'));
  assert.deepEqual(sites.filter(({ kind }) => kind === 'timer').map(({ file }) => file), ['tests/support/reflectedTimer.ts']);
});

test('nothing but the cleanup owner runs a stop listener: each stop signal aborts only in an owner\'s listeners, and the owners are those named', () => {
  const census = openCodeSymbolCensus();
  const aborts = census.filter(({ kind }) => kind === 'abort');
  const outside = aborts.filter(({ controller, announced }) => STOP_SCOPES.has(controller!) && !announced).map(({ file, line, controller }) => `${file}:${line} ${controller}`);
  const others: Record<string, string[]> = {};
  for (const { file, controller } of aborts.filter(({ controller: name }) => !STOP_SCOPES.has(name!))) (others[file] ??= []).push(controller!);
  const owners: Record<string, number> = {};
  for (const { file } of census.filter(({ kind }) => kind === 'owner')) owners[file] = (owners[file] ?? 0) + 1;
  assert.deepEqual({ outside, others, owners }, { outside: [], others: ABORTS, owners: OWNERS });
});

test('the registry neither loops over a stop, arms a deadline nor stops a server outside the owner: its drains and each server\'s stops are owner attempts', () => {
  const lines = code.get('src/node/serverRegistry.ts')!;
  const trimmed = (pattern: RegExp) => lines.flatMap((line, index) => (pattern.test(line) ? [{ index, line: line.trim() }] : []));
  const loops = trimmed(/\b(?:for|while)\s*\(|\bdo\s*\{/u).map(({ line }) => line);
  // Only the owner retries: the attempts a stop gets are the owner's, and each stop of a server is an owner's work, its
  // start or the one try `drainStop` makes, which only an owner's start calls.
  const retries = trimmed(/\bOPENCODE_SERVER_STOP_ATTEMPTS\b/u).map(({ line }) => line).filter((line) => !line.startsWith('export const '));
  const opening = trimmed(/^\s*const drainStop = /u)[0]?.index ?? -1;
  const closing = lines.findIndex((line, index) => index > opening && line === '  };');
  const stops = trimmed(/\.stop\(\)/u).map(({ index, line }) => (index > opening && index < closing ? `drainStop: ${line}` : line));
  const calls = trimmed(/\bdrainStop\(/u).map(({ line }) => line);
  assert.deepEqual({ loops, retries, stops, calls, timers: TIMERS['src/node/serverRegistry.ts'] }, {
    loops: REGISTRY_LOOPS, retries: ['join: \'work\', retry: true, attempts: OPENCODE_SERVER_STOP_ATTEMPTS,'],
    stops: ['drainStop: await record.stop();', 'release: createOpenCodeCleanupOwner({ join: \'work\', start: () => ({ done: record.stop() }) }),'],
    calls: ['start: () => ({ done: drainStop(record, entry) }),'], timers: undefined,
  });
});
