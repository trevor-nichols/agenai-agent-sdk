// ------------------------------------------------------------------------------------------------
//                credentialArrivalOrders.test.ts - Every arrival order of the report, released after every step
// ------------------------------------------------------------------------------------------------
// The status reply, the settings reply and a completed file read arrive in every order; the held stderr is released after each
// step (tests/support/arrivalOrders.ts). Whatever has arrived stays available to every later run, and each run classifies all of
// it: every release shows the line exactly, each value the arrivals so far decide as the placeholder and the rest, the ordinary
// controls among them, as written. The review's two
// orders come first: the settings reply, its file read, then the status reply, with a sensitive plugin option only the status
// reply resolves; and an empty status reply before settings carrying a managed header.

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import {
  arrive, CONTROLS, GLOBAL_FILE, LINE, MANAGED_FILE, plugin, released, SETTINGS, SETTINGS_FILE, STATUS, VALUES, type Arrival,
} from './support/arrivalOrders.js';
import { temporaryDirectory } from './support/harness.js';
import { CLAUDE_CODE_HELD_STDERR_MAX_BYTES } from '../src/node/diagnostics.js';
import { INITIALIZE, openRealPeer, until, type ScriptedClaudeCodePeerStep } from './support/realPeer.js';
import { reply, scripted, WITHHELD } from './support/reportPeer.js';

/** At a release after `arrived`: the line exactly, each value they decide the placeholder, the rest and the controls as written. */
function assertRelease(shown: string, arrived: readonly Arrival[]) {
  assert.equal(shown, released(arrived), `after ${arrived.join(' ') || 'nothing'}`);
  for (const control of CONTROLS) assert.ok(shown.includes(` ${control} `), control);
}

test('the settings reply, its file read, then the status reply: a sensitive plugin option is masked on the release that follows, its ordinary twin visible', {
  timeout: 60_000 }, async (t) => {
  assertRelease((await arrive(t, ['T', 'F', 'S'], 3)).shown, ['T', 'F', 'S']);
});

for (const order of [['S', 'T'], ['T', 'S']] as const) {
  test(`an empty status reply and settings carrying a managed header (${order.join(' then ')}): the header is masked once both have come`, {
    timeout: 60_000 }, async (t) => {
    const managed = 'test-value-0126-managed-only';
    const status = reply('recorded-status-0', { mcpServers: [] });
    const settings = reply('recorded-settings-0', { effective: { managedMcpServers: { corp: { type: 'http', url: 'https://corp.example.invalid/mcp',
      headers: { Authorization: `Bearer ${managed}` } } } } });
    // The second reply comes a moment after the first, both before the wait for the report ends.
    const run = await scripted(t, { responses: { initialize: [INITIALIZE], mcp_status: [status], get_settings: [settings] },
      steps: [{ awaitControl: order[0] === 'S' ? 'get_settings' : 'mcp_status' }, { pause: 300 }, { respond: order[0] === 'S' ? 'get_settings' : 'mcp_status' }] },
    `process.stderr.write(${JSON.stringify(`startup: ${managed} platform end\n`)});`);
    await run.opened;
    assert.equal(run.text(), `startup: ${PLACEHOLDER} platform end\n`);
  });
}

/** Every order of the three arrivals. */
const ORDERS: readonly (readonly Exclude<Arrival, 'P'>[])[] = [['S', 'T', 'F'], ['S', 'F', 'T'], ['T', 'S', 'F'], ['T', 'F', 'S'], ['F', 'S', 'T'], ['F', 'T', 'S']];

for (const order of ORDERS) {
  for (const step of [1, 2, 3]) {
    test(`${order.join(' ')}, released after ${order.slice(0, step).join(' ')}: every value they decide is masked, the controls visible`, { timeout: 60_000 }, async (t) => {
      assertRelease((await arrive(t, order, step)).shown, order.slice(0, step));
    });
  }
}

test('the table covers every value of the line', () => {
  assert.equal(LINE.split(' ').filter((word) => Object.values(VALUES).some((value) => value.text === word)).length, Object.keys(VALUES).length);
});

// A session: its read before Claude starts (P) is the first file read, so the replies come after it, in either order or not at all
// before the wait for the report ends. A reply not named is withheld past it; the second of two comes a moment after the first.
// The report's own file passes decide nothing that read has not.
const SESSION_ORDERS: readonly (readonly Arrival[])[] = [['P'], ['P', 'S'], ['P', 'T'], ['P', 'S', 'T'], ['P', 'T', 'S']];
const REQUEST = { S: 'mcp_status', T: 'get_settings' } as const;

function steps(replies: readonly ('S' | 'T')[]): ScriptedClaudeCodePeerStep[] {
  if (replies.length === 2) return [{ awaitControl: REQUEST[replies[1]!] }, { pause: 300 }, { respond: REQUEST[replies[1]!] }];
  const withheld = (['S', 'T'] as const).filter((reply) => !replies.includes(reply)).map((reply) => REQUEST[reply]);
  return withheld.length === 2 ? [{ awaitUser: null }, ...withheld.map((subtype) => ({ respond: subtype }))] : WITHHELD(withheld[0]!);
}

for (const arrived of SESSION_ORDERS) {
  test(`a session, ${arrived.join(' then ')}: its released line masks every value they decide, the controls visible`, { timeout: 60_000 }, async (t) => {
    const managed = await temporaryDirectory(t);
    await writeFiles(managed, { 'managed-settings.json': MANAGED_FILE });
    const replies = arrived.filter((arrival): arrival is 'S' | 'T' => arrival === 'S' || arrival === 'T');
    const run = await scripted(t, { responses: { initialize: [INITIALIZE], mcp_status: [reply('recorded-status-0', { mcpServers: STATUS })],
      get_settings: [reply('recorded-settings-0', SETTINGS)] }, steps: steps(replies) }, `process.stderr.write(${JSON.stringify(LINE)});`, (root) => {
      const home = dirname(root);
      return { '.claude/settings.json': SETTINGS_FILE, '.claude/.claude.json': GLOBAL_FILE,
        '.claude/plugins/installed_plugins.json': { version: 2, plugins: Object.fromEntries(['vault', 'atlas'].map((name) => [`${name}@local`,
          [{ scope: 'user', installPath: join(home, 'plugins', name) }]])) },
        'plugins/vault/.claude-plugin/plugin.json': plugin('vault', true), 'plugins/atlas/.claude-plugin/plugin.json': plugin('atlas', false) };
    }, { env: { CLAUDE_CODE_MANAGED_SETTINGS_PATH: managed } });
    await run.opened;
    assertRelease(run.text(), arrived);
  });
}

test('stderr past its bound before Claude answers its handshake: what the session folder\'s files name, read before Claude started, is masked on it', {
  timeout: 60_000 }, async (t) => {
  const token = 'test-value-0131-before-handshake';
  const received: Buffer[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [] }, { stderr: (chunk) => { received.push(Buffer.from(chunk)); } });
  // The session folder's own settings, which only the opening's read before Claude starts reads.
  await writeFiles(peer.directory, { 'project/.claude/settings.json': { env: { ANTHROPIC_AUTH_TOKEN: token } } });
  // The session's Claude writes as it starts, before reading anything: only the read before it started can have learned the token.
  const executable = join(peer.directory, 'claude');
  const anchor = 'const behavior = JSON.parse(';
  await writeFile(executable, (await readFile(executable, 'utf8')).replace(anchor, `if (process.argv.includes('stream-json')) process.stderr.write(${
    JSON.stringify(`startup: ${token} end\n`)} + 'x'.repeat(${CLAUDE_CODE_HELD_STDERR_MAX_BYTES})); ${anchor}`));
  const opened = Promise.resolve(peer.session(undefined, join(peer.directory, 'project'))).then(async (session) => { await session.close({ reason: 'shutdown' }); },
    () => undefined);
  await until(() => Buffer.concat(received).toString('utf8').includes(' end'));
  assert.equal(Buffer.concat(received).toString('utf8').split('\n')[0], `startup: ${PLACEHOLDER} end`);
  await opened;
});
