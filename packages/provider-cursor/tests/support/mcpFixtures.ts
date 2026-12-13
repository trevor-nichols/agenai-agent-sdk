// ------------------------------------------------------------------------------------------------
//                mcpFixtures.ts - Isolated MCP fixtures and discovery control
// ------------------------------------------------------------------------------------------------

import { AsyncLocalStorage, createHook } from 'node:async_hooks';
import fs, { mkdir, mkdtemp, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';

export const payload = (value: string) => 'Authorization: Bearer ' + value;
export const observations = (value: string) => [
  { source: 'delta', payload: { type: 'tool-call-completed', callId: 'native-mcp', modelCallId: 'model',
    toolCall: { type: 'mcp', args: { providerIdentifier: 'file-server', toolName: 'probe', args: {} },
      result: { status: 'error', error: { message: payload(value) } } } } },
  { source: 'delta', payload: { type: 'text-delta', text: payload(value) } },
] as const;

export async function mcpWorkspace(t: TestContext) {
  const workspace = await mkdtemp(join(tmpdir(), 'cursor-mcp-handshake-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const file = join(workspace, '.cursor/mcp.json');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, '{"mcpServers":{}}');
  return { workspace, file };
}

export function holdReads(t: TestContext, ...files: string[]) {
  const scans = files.map((file) => ({
    file, entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), visited: false,
    exited: false, signal: undefined as AbortSignal | undefined,
  }));
  const opener = fs.open;
  let reads = 0;
  // A config read opens the file and reads through its handle, which carries the read's signal.
  const mock = t.mock.method(fs, 'open', async (path: unknown, ...args: unknown[]) => {
    const handle = await Reflect.apply(opener, fs, [path, ...args]) as FileHandle;
    if (typeof path !== 'string' || !files.includes(path)) return handle;
    reads++;
    const gate = scans.find((scan) => scan.file === path && !scan.visited);
    if (!gate) return handle;
    gate.visited = true;
    const read = handle.readFile.bind(handle);
    Reflect.set(handle, 'readFile', async (options: { signal?: AbortSignal } & Record<string, unknown> = {}) => {
      const signal = options.signal;
      gate.signal = signal;
      const release = () => gate.release.resolve();
      signal?.addEventListener('abort', release, { once: true });
      gate.entered.resolve();
      try {
        if (!signal?.aborted) await gate.release.promise;
        signal?.throwIfAborted();
      } finally {
        signal?.removeEventListener('abort', release);
        gate.exited = true;
      }
      return read(options);
    });
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return { scans, get reads() { return reads; }, release() { for (const scan of scans) scan.release.resolve(); } };
}

export function watchDiscoveryTimers(t: TestContext) {
  const scope = new AsyncLocalStorage<boolean>();
  const timers = new Set<number>();
  const hook = createHook({
    init(id, type) { if (type === 'Timeout' && scope.getStore()) timers.add(id); },
    destroy(id) { timers.delete(id); },
  }).enable();
  t.after(() => { hook.disable(); scope.disable(); });
  return { run<T>(execute: () => T) { return scope.run(true, execute); }, timers };
}

export async function marketplaceFixture(t: TestContext) {
  const { workspace } = await mcpWorkspace(t);
  const previous = process.env.HOME;
  const home = join(workspace, 'fixture-home');
  process.env.HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; });
  const files = (name: string) => join(home, '.cursor/plugins/cache/cursor-public', name, '1.0.0/.mcp.json');
  async function install(name: string, token: string) {
    const variable = 'MS010_MARKETPLACE_' + name.toUpperCase() + '_TOKEN';
    const prior = process.env[variable];
    process.env[variable] = token;
    t.after(() => { if (prior === undefined) delete process.env[variable]; else process.env[variable] = prior; });
    const file = files(name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ mcpServers: { probe: { url: 'https://example.invalid', headers: {
      Authorization: 'Bearer ${env:' + variable + '}',
    } } } }));
    await writeFile(join(dirname(file), '.cache-complete'), '');
  }
  return { workspace, install, files };
}
