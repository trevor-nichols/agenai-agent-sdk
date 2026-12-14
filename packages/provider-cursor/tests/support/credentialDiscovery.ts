// ------------------------------------------------------------------------------------------------
//                credentialDiscovery.ts - Synthetic Cursor stores and driver-only filesystem observations
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import promises, { mkdir, symlink, writeFile, type FileHandle } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CursorSdkModule } from '../../src/node/index.js';
import { assertFixtureEnvironment } from './fixtureEnvironment.mjs';
import { isWithin } from './fixturePaths.mjs';

export const stores = ['sdk', 'current', 'sibling', 'inline', 'project', 'user', 'plugin'] as const;
export type Store = typeof stores[number];
export const marker = (store: Store) => 'fixture-only-discovery-' + store + '-8319';
export const rotated = { current: 'renewed-oauth-value-8319', plugin: 'installed-plugin-value-8319' };

export async function plantDiscoveryStores() {
  assertFixtureEnvironment();
  const workspace = join(fs.realpathSync.native(tmpdir()), 'current');
  const data = join(homedir(), '.cursor');
  const projects = join(data, 'projects');
  // Cursor's workspace-paths.js joins the alphanumeric runs of the full workspace path.
  const current = join(projects, workspace.match(/[a-zA-Z0-9]+/gu)!.join('-'));
  const files = {
    sdk: join(data, 'sdk', 'scripted-login.json'),
    current: join(current, 'mcp-auth.json'),
    sibling: join(projects, 'unrelated', 'mcp-auth.json'),
    inline: join(current, 'mcp-inline-auth.json'),
    project: join(workspace, '.cursor', 'mcp.json'),
    user: join(data, 'mcp.json'),
    plugin: join(data, 'plugins', 'local', 'sample', '.mcp.json'),
  };
  const target = join(tmpdir(), 'linked-inline.json');
  function record(store: Store, value: string) {
    return store === 'sdk' ? { version: 1, backendUrl: 'https://api2.cursor.sh', createdAtMs: 1, apiKey: value }
      : store === 'project' || store === 'user' || store === 'plugin'
        ? { mcpServers: { [store]: { url: 'https://example.invalid/mcp', headers: { 'X-Api-Key': value } } } }
        : { probe: { tokens: { access_token: value, token_type: 'Bearer' } } };
  }
  for (const store of stores) {
    const file = files[store];
    await mkdir(dirname(file), { recursive: true });
    await writeFile(store === 'inline' ? target : file, JSON.stringify(record(store, marker(store))));
  }
  await symlink(target, files.inline);
  // Without the SDK port the adapter falls back to the conventional path.
  const fallback = join(data, 'sdk', 'auth.json');
  await symlink(files.sdk, fallback);
  // Stage the simulated executor's changes before observing opens. Publish them only after preflight.
  const updates = ['current', 'plugin'] as const;
  for (const store of updates) await writeFile(files[store] + '.next', JSON.stringify(record(store, rotated[store])));
  function rotate() {
    for (const store of updates) fs.renameSync(files[store] + '.next', files[store]);
  }

  // Include both spellings on systems where the temporary directory itself is a link.
  const paths = new Map<string, Store>();
  for (const store of stores) {
    paths.set(files[store], store);
    paths.set(fs.realpathSync.native(files[store]), store);
  }
  paths.set(target, 'inline');
  paths.set(fallback, 'sdk');
  const roots = [data, workspace].flatMap((root) => [root, fs.realpathSync.native(root)]);
  function sourceOf(arg: unknown) {
    const path = arg instanceof URL ? fileURLToPath(arg) : Buffer.isBuffer(arg) ? arg.toString() : arg;
    if (typeof path !== 'string') return;
    const absolute = resolve(path);
    const store = paths.get(absolute);
    if (store) return store;
    const root = roots.find((entry) => isWithin(entry, absolute));
    if (!root) return;
    if (isWithin(join(root, 'projects'), absolute)) return 'projects';
    if (isWithin(join(root, 'plugins'), absolute)) return 'plugins';
    return 'other';
  }
  return { workspace, files, target, sourceOf, rotate };
}

type Fixture = Awaited<ReturnType<typeof plantDiscoveryStores>>;
type Source = NonNullable<ReturnType<Fixture['sourceOf']>>;
type Kind = 'directory' | 'open' | 'attempt' | 'read' | 'metadata' | 'denied' | 'git';
export type Access = { source: Source; kind: Kind };

// Install over the isolated-home guards in a child before importing the driver. Keep opens
// separate from handle reads, including probes for nonexistent companion files.
export async function observeDiscovery<T>(fixture: Fixture, deny: Store | undefined, run: (take: () => Access[]) => Promise<T>) {
  const pending: Access[] = [];
  const restore: Array<() => void> = [];
  function watch(owner: object, key: string, kind: Kind, handleSource?: Source) {
    const original = Reflect.get(owner, key);
    if (typeof original !== 'function') return;
    const inherited = !Object.hasOwn(owner, key);
    const proxy = new Proxy(original, {
      apply(call, receiver, args) {
        if (kind === 'git' && args[0]?.file !== 'git') return Reflect.apply(call, receiver, args);
        const source = handleSource ?? fixture.sourceOf(args[0]);
        if (!source) return Reflect.apply(call, receiver, args);
        if (kind === 'read') {
          pending.push({ source, kind: 'attempt' });
          if (source === deny) {
            pending.push({ source, kind: 'denied' });
            throw Object.assign(new Error('Synthetic store read denied'), { code: 'EACCES' });
          }
          const completed = () => { pending.push({ source, kind: 'read' }); };
          if (owner === fs && key === 'readFile') {
            const callback = args.at(-1);
            args[args.length - 1] = function (this: unknown, error: unknown, ...values: unknown[]) {
              if (!error) completed();
              return Reflect.apply(callback, this, [error, ...values]);
            };
            return Reflect.apply(call, receiver, args);
          }
          const value = Reflect.apply(call, receiver, args);
          if (key === 'readFileSync') completed();
          else if (key === 'createReadStream') (value as fs.ReadStream).once('end', completed);
          else return (value as Promise<unknown>).then((data) => { completed(); return data; });
          return value;
        }
        pending.push({ source, kind });
        const result = Reflect.apply(call, receiver, args);
        if (owner !== promises || key !== 'open') return result;
        return (result as Promise<FileHandle>).then((handle) => {
          for (const method of ['readFile', 'read', 'readv', 'createReadStream']) watch(handle, method, 'read', source);
          return handle;
        });
      },
    });
    assert(Reflect.set(owner, key, proxy));
    restore.push(() => { if (inherited) Reflect.deleteProperty(owner, key); else Reflect.set(owner, key, original); });
  }
  try {
    watch(ChildProcess.prototype, 'spawn', 'git', 'project');
    watch(fs.realpathSync, 'native', 'metadata');
    watch(fs.realpath, 'native', 'metadata');
    for (const [kind, names] of [
      ['metadata', ['realpath', 'access', 'exists', 'lstat', 'stat', 'readlink']],
      ['directory', ['opendir', 'readdir']],
      ['open', ['open', 'openAsBlob']],
      ['read', ['readFile', 'createReadStream']],
    ] as const) for (const name of names) {
      watch(fs, name, kind);
      watch(fs, name + 'Sync', kind);
      watch(promises, name, kind);
    }
    syncBuiltinESMExports();
    return await run(() => pending.splice(0));
  } finally {
    for (const undo of restore.reverse()) undo();
    syncBuiltinESMExports();
  }
}

// Import the scripted SDK only after the child has installed the filesystem observers.
export async function discoveryPort(fixture: Fixture, values: string[], checkpoint: (phase: string) => void) {
  const { createScriptedCursorSdk, loadCursorFixture } = await import('../../src/testing/index.js');
  const { observations } = await import('./mcpFixtures.js');
  const rows = observations(values.join(' | '));
  const fixtureRun = await loadCursorFixture('compatibility');
  const sdk = createScriptedCursorSdk({ ...fixtureRun, rows });
  const { args, result } = rows[0].payload.toolCall;
  const mcpResult = (callId: string) => ({ type: 'tool_call', agent_id: fixtureRun.agentId, run_id: fixtureRun.result.id,
    call_id: callId, name: 'mcp', status: 'completed', args, result } as const);
  const streaming = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  const port: CursorSdkModule = {
    ...sdk,
    getDefaultSdkAuthPath: () => fixture.files.sdk,
    Cursor: { ...sdk.Cursor, auth: {
      async status() { return { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' }; },
      async login() { throw new Error('Unexpected login'); },
      async logout() { throw new Error('Unexpected logout'); },
    } },
    Agent: {
      async create(options) {
        const agent = await sdk.Agent.create(options);
        return { ...agent,
          async reload() { sdk.calls.effects.push('reload'); },
          async send(message, options) {
            checkpoint('preflight');
            fixture.rotate();
            return agent.send(message, options);
          },
          async summarize() {
            checkpoint('summaryPreflight');
            const run = await agent.summarize!();
            return { ...run, async *stream() { yield mcpResult('manual-mcp'); yield* run.stream(); } };
          },
        };
      },
      async resume(id, options) {
        const agent = await sdk.Agent.resume!(id, options);
        return { ...agent, async send(message, options) {
          const run = await agent.send(message, options);
          return { ...run,
            async *stream() {
              streaming.resolve();
              await canceled.promise;
              // An installed refresh hook warns on a late MCP result, even if the refresh is a no-op.
              yield mcpResult('late-mcp');
              yield* run.stream();
            },
            async cancel() { await run.cancel(); canceled.resolve(); },
          };
        } };
      },
    },
  };
  return { port, calls: sdk.calls, streaming: streaming.promise };
}
