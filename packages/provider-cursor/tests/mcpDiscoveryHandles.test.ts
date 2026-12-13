// ------------------------------------------------------------------------------------------------
//                mcpDiscoveryHandles.test.ts - MCP config handles close and sizes bound the opened file
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { definition, open } from './support.js';
import { compatibility } from './support/recordings.js';

async function pluginHome(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'cursor-mcp-handles-'));
  const before = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (before === undefined) delete process.env.HOME;
    else process.env.HOME = before;
    await rm(home, { recursive: true, force: true });
  });
  const plugin = join(home, '.cursor/plugins/local/probe/.mcp.json');
  await mkdir(dirname(plugin), { recursive: true });
  return plugin;
}

test('a plugin config whose open settles after the discovery bound is closed', { timeout: 10_000 }, async (t) => {
  const plugin = await pluginHome(t);
  await writeFile(plugin, JSON.stringify({ mcpServers: { plugin: { url: 'https://example.invalid' } } }));
  const hung = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const late = Promise.withResolvers<FileHandle>();
  const opener = fs.open;
  const mock = t.mock.method(fs, 'open', async (path: unknown, ...args: unknown[]) => {
    if (path !== plugin) return Reflect.apply(opener, fs, [path, ...args]);
    entered.resolve();
    await hung.promise;
    const handle = await Reflect.apply(opener, fs, [path, ...args]) as FileHandle;
    late.resolve(handle);
    return handle;
  });
  syncBuiltinESMExports();
  t.after(async () => {
    hung.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
  const diagnostics: string[] = [];
  const { registry } = await open({ settingSources: ['plugins'], sdk: async () => sdk,
    onDiagnostic({ reasonCode }) { diagnostics.push(reasonCode); } });
  try {
    const [ready] = await Promise.all([registry.checkReadiness(definition.instanceId), entered.promise]);
    assert.equal(ready.status, 'ready');
    assert(diagnostics.includes('cursor_credential_discovery_timeout'));
    // The hung mount answers after the bound fired.
    hung.resolve();
    const handle = await late.promise;
    for (let attempt = 0; attempt < 50 && handle.fd !== -1; attempt++) await delay(10);
    const fd = handle.fd;
    if (fd !== -1) await handle.close();
    assert.equal(fd, -1, 'the late handle is closed');
  } finally { await registry.dispose(); }
});

test("a plugin config over Cursor's 10 MiB bound is not read, even when its path looked smaller", { timeout: 10_000 }, async (t) => {
  const plugin = await pluginHome(t);
  const small = join(dirname(plugin), 'small.json');
  await writeFile(small, '{}');
  await writeFile(plugin, JSON.stringify({ mcpServers: { plugin: { url: 'https://example.invalid' } } }) + ' '.repeat(10_485_761));
  // The check sees a small file, and the path holds an oversized one by the time it is opened.
  const original = fs.lstat;
  const checked = t.mock.method(fs, 'lstat', (path: unknown, ...args: unknown[]) =>
    Reflect.apply(original, fs, [path === plugin ? small : path, ...args]));
  const opener = fs.open;
  let reads = 0;
  const opened = t.mock.method(fs, 'open', async (path: unknown, ...args: unknown[]) => {
    const handle = await Reflect.apply(opener, fs, [path, ...args]) as FileHandle;
    if (path !== plugin) return handle;
    const read = handle.readFile.bind(handle);
    Reflect.set(handle, 'readFile', (...options: Parameters<FileHandle['readFile']>) => {
      reads++;
      return read(...options);
    });
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    checked.mock.restore();
    opened.mock.restore();
    syncBuiltinESMExports();
  });
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
  const { registry } = await open({ settingSources: ['plugins'], sdk: async () => sdk });
  try {
    assert.equal((await registry.checkReadiness(definition.instanceId)).status, 'ready');
    assert(checked.mock.calls.some(({ arguments: [path] }) => path === plugin), 'the plugin config was checked');
    assert(opened.mock.calls.some(({ arguments: [path] }) => path === plugin), 'the plugin config was opened');
    assert.equal(reads, 0);
  } finally { await registry.dispose(); }
});
