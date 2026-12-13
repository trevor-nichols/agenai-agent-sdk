// ------------------------------------------------------------------------------------------------
//                boundedReads.test.ts - A request ends at its deadline whatever fetch does; a file read stops past its bound (round 19 A items 6-7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, type PathLike } from 'node:fs';
import fsPromises, { open } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { openCodeAzureCli } from '../src/node/ambient/azure.js';
import { listOpenCodeDirectoryBounded, listOpenCodeSubdirectoriesBounded, readOpenCodeFileBounded } from '../src/node/boundedFile.js';
import { createOpenCodeHttpClient, OpenCodeTransportError } from '../src/node/transport/client.js';

test('a request whose injected fetch ignores its abort rejects at its 40 ms deadline, and the reply after it is ignored', async () => {
  const replies: ((response: Response) => void)[] = [];
  const fetch = (() => new Promise<Response>((resolve) => { replies.push(resolve); })) as typeof globalThis.fetch;
  const client = createOpenCodeHttpClient({ origin: 'http://127.0.0.1:9', directory: tmpdir(), fetch, requestTimeoutMs: 40 });
  try {
    const outcome = client.request({ operation: 'server.info', method: 'GET', path: '/api/info' })
      .then((value) => ({ value }), (error: unknown) => ({ error }));
    const settled = await Promise.race([outcome, delay(100).then(() => 'pending' as const)]);
    assert.notEqual(settled, 'pending', 'still pending at 100 ms');
    replies[0]!(new Response(JSON.stringify({ version: '2.2.5' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const result = await outcome;
    assert.ok('error' in result && result.error instanceof OpenCodeTransportError && result.error.category === 'timeout', JSON.stringify(result));
  } finally {
    client.dispose();
  }
});

test('a reply that arrives after its request timed out is ignored entirely: an unrecognized status reaches no shape diagnostic', async () => {
  const reasons: string[] = [];
  const fetch = (async () => {
    await delay(80);
    return new Response(JSON.stringify({ _tag: 'UnheardOfError' }), { status: 599, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  const client = createOpenCodeHttpClient({ origin: 'http://127.0.0.1:9', directory: tmpdir(), fetch, requestTimeoutMs: 30,
    failures: { enabled: true, report: (failure) => { reasons.push(failure.reasonCode); } } });
  try {
    await assert.rejects(client.request({ operation: 'server.info', method: 'GET', path: '/api/info' }), { name: 'OpenCodeTransportError', category: 'timeout' });
    await delay(150);
    assert.deepEqual(reasons, []);
  } finally {
    client.dispose();
  }
});

test('a file that grows after its size is checked is read to one byte past the bound, never whole, and is unread', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agen-ai-opencode-bounded-'));
  const path = join(directory, 'grows.txt');
  writeFileSync(path, 'x');
  const probe = await open(path);
  const handles = Object.getPrototypeOf(probe) as Record<'stat' | 'read', (...args: unknown[]) => Promise<any>>;
  await probe.close();
  const { stat, read } = handles;
  let bytes = 0;
  // The file grows between `stat` and the read, as another writer can make it.
  handles.stat = async function grown(this: unknown, ...args: unknown[]) {
    const stats = await stat.apply(this, args);
    appendFileSync(path, 'y'.repeat(256));
    return stats;
  };
  handles.read = async function counted(this: unknown, ...args: unknown[]) {
    const result = await read.apply(this, args);
    bytes += result.bytesRead;
    return result;
  };
  try {
    assert.deepEqual(await readOpenCodeFileBounded(path, 64), { kind: 'unread' });
    assert.ok(bytes <= 65, `${bytes} bytes read`);
  } finally {
    Object.assign(handles, { stat, read });
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a read, a listing and the Azure CLI\'s PATH lookup the file system never answers (a hung mount) each end with their deadline: '
  + 'unread, unlisted, and the lookup unread', async (t) => {
  const hung = join(tmpdir(), 'agen-ai-opencode-hung-mount');
  const never = () => new Promise<never>(() => undefined);
  const original = { open: fsPromises.open, readdir: fsPromises.readdir, stat: fsPromises.stat };
  t.mock.method(fsPromises, 'open', (path: PathLike, ...rest: [never?]) => (String(path).startsWith(hung) ? never() : original.open(path, ...rest)));
  t.mock.method(fsPromises, 'readdir', (path: PathLike, ...rest: [never?]) => (String(path).startsWith(hung) ? never() : original.readdir(path, ...rest)));
  t.mock.method(fsPromises, 'stat', (path: PathLike, ...rest: [never?]) => (String(path).startsWith(hung) || String(path).endsWith('hung-link')
    ? never() : original.stat(path, ...rest)));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  // Each deadline's own timer keeps the process alive while the call waits: `AbortSignal.timeout`'s does not.
  const within = async <T>(work: (signal: AbortSignal) => Promise<T>) => {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 50);
    try {
      return await work(deadline.signal);
    } finally {
      clearTimeout(timer);
    }
  };
  assert.deepEqual(await within((signal) => readOpenCodeFileBounded(join(hung, 'credentials'), 64, signal)), { kind: 'unread' });
  assert.equal(await within((signal) => listOpenCodeDirectoryBounded(join(hung, 'cache'), signal)), undefined);
  assert.deepEqual(await within((signal) => openCodeAzureCli({ env: { PATH: hung }, cwd: tmpdir(), signal })), { values: [], untraced: 0, unread: 1 });
  // Subdirectories as a reader opening them by path finds them: a link to a folder counts, one whose target never answers is unanswered.
  const listed = mkdtempSync(join(tmpdir(), 'agen-ai-opencode-links-'));
  try {
    for (const name of ['folder', 'target']) mkdirSync(join(listed, name));
    writeFileSync(join(listed, 'file'), '');
    symlinkSync(join(listed, 'target'), join(listed, 'linked'));
    symlinkSync(join(listed, 'file'), join(listed, 'file-link'));
    symlinkSync(join(listed, 'target'), join(listed, 'hung-link'));
    const found = await within((signal) => listOpenCodeSubdirectoriesBounded(listed, signal));
    assert.deepEqual({ names: [...found?.names ?? []].sort(), unanswered: found?.unanswered }, { names: ['folder', 'linked', 'target'], unanswered: 1 });
  } finally {
    rmSync(listed, { recursive: true, force: true });
  }
});
