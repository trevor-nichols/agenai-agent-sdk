// ------------------------------------------------------------------------------------------------
//                mcpAuthStoreFailures.test.ts - Broken, blocking and late MCP OAuth stores
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { payload } from './support/mcpFixtures.js';
import { authDataDir, authStore, publishPastStore } from './support/mcpAuthStore.js';

const token = 'test-value-0000-readable-access';
const readable = JSON.stringify({ server: { tokens: { access_token: token } } });

// A FIFO left behind would hold any reader that opened it without O_NONBLOCK. A
// child process stands in as its writer, because a held reader may occupy every
// file thread this process has.
async function fifoStore(t: TestContext, project: string) {
  const directory = join(authDataDir(), 'projects', project);
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'mcp-auth.json');
  execFileSync('mkfifo', [path]);
  t.after(async () => {
    execFileSync(process.execPath, ['-e', `const fs = require('node:fs'); fs.closeSync(fs.openSync(${JSON.stringify(path)}, ${constants.O_RDWR | constants.O_NONBLOCK}));`]);
    await rm(directory, { recursive: true, force: true });
  });
}

test('a store that cannot be processed is reported and every other project stays protected', async (t) => {
  for (const kind of ['directory', 'fifo', 'socket'] as const) await t.test(kind, async (row) => {
    const directory = join(authDataDir(), 'projects', `a-broken-${kind}`);
    if (kind === 'fifo') await fifoStore(row, `a-broken-${kind}`);
    else {
      await mkdir(directory, { recursive: true });
      row.after(() => rm(directory, { recursive: true, force: true }));
      if (kind === 'directory') await mkdir(join(directory, 'mcp-auth.json'));
      else {
        // A Unix socket path cannot be opened as a file at all.
        const socketDirectory = await mkdtemp(join('/tmp', 'cursor-store-'));
        const server = createServer();
        await new Promise<void>((done) => server.listen(join(socketDirectory, 's'), done));
        row.after(async () => { await new Promise((done) => server.close(done)); await rm(socketDirectory, { recursive: true, force: true }); });
        execFileSync('ln', ['-s', join(socketDirectory, 's'), join(directory, 'mcp-auth.json')]);
      }
    }
    await authStore(row, authDataDir(), `b-readable-${kind}`, readable);
    const { text, warnings } = await publishPastStore(token);
    assert.equal(text, payload('[REDACTED]'));
    assert.deepEqual(warnings, ['cursor_credential_discovery_timeout']);
  });
});

test('a FIFO store never holds one of Node\'s file threads', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'cursor-thread-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await writeFile(join(scratch, 'ordinary.txt'), 'ordinary');
  await fifoStore(t, 'unrelated-fifo');
  await authStore(t, authDataDir(), 'protected-project', readable);
  // Node runs file operations on four threads, so four blocked opens would stall every later read.
  for (let turn = 0; turn < 4; turn++) assert.equal((await publishPastStore(token)).text, payload('[REDACTED]'));
  assert.equal(await Promise.race([readFile(join(scratch, 'ordinary.txt'), 'utf8'), delay(2_000, 'blocked')]), 'ordinary');
});

test('a store that never finishes reading keeps every store already read when the bound fires', async (t) => {
  const slow = join(authDataDir(), 'projects', 'a-slow-project', 'mcp-auth.json');
  await authStore(t, authDataDir(), 'a-slow-project', readable.replace(token, 'test-value-0000-slow-access'));
  await authStore(t, authDataDir(), 'b-readable-project', readable);
  const held = Promise.withResolvers<never>();
  t.after(() => held.reject(new Error('released')));
  for (const name of ['open', 'readFile'] as const) {
    const original = fs[name] as (...args: unknown[]) => Promise<unknown>;
    const mock = t.mock.method(fs, name, (path: unknown, ...args: unknown[]) => path === slow ? held.promise : Reflect.apply(original, fs, [path, ...args]));
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  }
  syncBuiltinESMExports();
  const { text, warnings } = await publishPastStore(token);
  assert.equal(text, payload('[REDACTED]'));
  assert.deepEqual(warnings, ['cursor_credential_discovery_timeout']);
});

test('tokens Cursor saves during a turn are learned before its MCP result is published', async (t) => {
  const late = 'test-value-0000-saved-during-send';
  const directory = join(authDataDir(), 'projects', 'refreshed-project');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { text, warnings, rows } = await publishPastStore(late, async () => {
    await mkdir(directory, { recursive: true });
    // Cursor writes the store with an atomic rename before it uses the tokens.
    await writeFile(join(directory, 'mcp-auth.json.tmp'), JSON.stringify({ server: { tokens: { access_token: late } } }));
    execFileSync('mv', [join(directory, 'mcp-auth.json.tmp'), join(directory, 'mcp-auth.json')]);
  });
  assert.equal(text, payload('[REDACTED]'));
  assert(!JSON.stringify(rows).includes(late));
  assert.deepEqual(warnings, []);
});
