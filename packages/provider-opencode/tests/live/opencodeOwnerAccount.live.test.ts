// ------------------------------------------------------------------------------------------------
//                opencodeOwnerAccount.live.test.ts - The owner's own OpenCode account: the home guard's one exception (item 12) - Node test
// ------------------------------------------------------------------------------------------------

// Run without the home guard (`test:live:owner`): this case alone uses the owner's real home and saved OpenCode login. It
// removes exactly the sessions it created, by their ids, through OpenCode's own API, and checks the database afterwards.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { resolveOpenCodeBinaryPath } from '../../src/node/binary.js';
import { assertLiveDependentOptions } from '../support/liveDependentOptions.js';
import { allowOpenCodeInOwnerHome } from '../support/openCodeGuard.js';
import { assertLiveTurn, baseEnvironment, enabled, liveTurn, openInstance, scratch, skipLiveRoute, startOwnServer } from './support.js';

allowOpenCodeInOwnerHome(import.meta.url);
const timeout = enabled?.timeoutMs ?? 300_000;
const home = process.env.HOME!;
const STABLE_CHANNELS = ['latest', 'dev', 'beta', 'next', 'prod'];

/**
 * Where the installed OpenCode keeps its database, as 2.2.5 names it (`nF`): `OPENCODE_DB`, else `opencode.db` on a stable
 * channel or with `OPENCODE_DISABLE_CHANNEL_DB`, else `opencode-<channel>.db`, against its data directory
 * (`$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode`). The channel is built in beside the version.
 */
function locateDatabase(): string {
  const binary = resolveOpenCodeBinaryPath({ ...(enabled?.binaryPath ? { binaryPath: enabled.binaryPath } : {}), env: process.env });
  assert.ok(binary, 'the installed OpenCode is found');
  const channel = /="\d+\.\d+\.\d+[^"]*",[\w$]+="([^"]+)",[\w$]+="cli"/u.exec(readFileSync(binary).toString('latin1'))?.[1];
  assert.ok(channel, 'the installed OpenCode names its channel');
  const disabled = ['1', 'true'].includes(process.env.OPENCODE_DISABLE_CHANNEL_DB ?? '');
  const name = process.env.OPENCODE_DB
    ?? (STABLE_CHANNELS.includes(channel) || disabled ? 'opencode.db' : `opencode-${channel.replace(/[^a-zA-Z0-9._-]/gu, '-')}.db`);
  assert.notEqual(name, ':memory:', 'OpenCode keeps its database on disk, where the run can be checked');
  const path = resolve(join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode'), name);
  assert.ok(existsSync(path), `OpenCode's database exists at ${path}`);
  return path;
}

type ReportedAuthentication = { connections?: readonly { integrationId: string; type: string }[] };

function authenticationOf(readiness: { diagnostics?: unknown }): ReportedAuthentication | undefined {
  return (readiness.diagnostics as { data?: { authentication?: ReportedAuthentication } } | undefined)?.data?.authentication;
}

/** The owner's session and message counts, read without writing. */
function counts(database: string): Readonly<Record<string, number>> {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return Object.fromEntries(['session_v2', 'session_message'].map((table) => [table,
      Number((db.prepare(`SELECT count(*) AS rows FROM ${table}`).get() as { rows: number }).rows)]));
  } finally {
    db.close();
  }
}

/** Deletes each session the run created, with its children, through the owner's own `opencode serve` (`DELETE /api/session/{id}`). */
async function removeSessions(ids: readonly string[], directory: string): Promise<void> {
  if (ids.length === 0) return;
  const server = await startOwnServer({ cwd: directory, env: baseEnvironment(home) });
  try {
    const authorization = `Basic ${Buffer.from(`opencode:${server.password}`).toString('base64')}`;
    for (const id of ids) {
      const response = await fetch(`${server.url}/api/session/${encodeURIComponent(id)}?location%5Bdirectory%5D=${encodeURIComponent(directory)}`,
        { method: 'DELETE', headers: { authorization } });
      assert.ok(response.status === 204 || response.status === 404, `OpenCode answered ${response.status} to deleting the run's session`);
    }
  } finally {
    await server.stop();
  }
}

test('harness login: the owner\'s existing OpenCode account runs a read-only turn', { skip: skipLiveRoute('harness-login'), timeout }, async (t) => {
  const database = locateDatabase();
  const place = scratch('owner');
  const before = counts(database);
  const created: string[] = [];
  const opened = await openInstance({ credentials: 'harness-login', env: baseEnvironment(home) });
  const run = async () => {
    assertLiveDependentOptions(t, await opened.instance.configuration!.listConfiguration());
    const readiness = await opened.instance.checkReadiness();
    assert.match(readiness.version ?? '', /^\d+\.\d+\.\d+/u, 'OpenCode reported its version');
    const connections = authenticationOf(readiness)?.connections;
    const accounts = (connections ?? []).filter((connection) => connection.type !== 'environment');
    if (accounts.length === 0) return false;
    const session = await opened.createSession(place.workspace);
    created.push(session.binding.conversationId);
    assertLiveTurn(await liveTurn(session, 'Reply with the single word READY. Do not use any tools.'));
    return true;
  };
  const failures: unknown[] = [];
  const ran = await run().catch((error: unknown) => { failures.push(error); });
  // Each step of the cleanup runs whatever the one before it did.
  await Promise.resolve().then(() => opened.dispose()).catch((error: unknown) => { failures.push(error); });
  await removeSessions(created, place.workspace).catch((error: unknown) => { failures.push(error); });
  await Promise.resolve().then(() => place.remove()).catch((error: unknown) => { failures.push(error); });
  await Promise.resolve().then(() => {
    const after = counts(database);
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      throw new assert.AssertionError({ message: 'the owner\'s database holds the session and message counts it held before the run', actual: after, expected: before });
    }
  }).catch((error: unknown) => { failures.push(error); });
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'the run, its cleanup or the database check failed');
  if (!ran) t.skip('No saved OpenCode account in the owner\'s home: OpenCode lists no connections, and no interactive login is started.');
});
