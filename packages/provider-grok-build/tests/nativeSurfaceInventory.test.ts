// ------------------------------------------------------------------------------------------------
//                nativeSurfaceInventory.test.ts - Updated Grok advertisements must be classified
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { createAcpClient } from '@agen-ai/acp-transport';
import { readGrokBuildFixture } from '@agen-ai/provider-grok-build/testing';
import { createGrokBuildAcpExtensionRegistry } from '../src/node/acpExtensions.js';
import { acpTransportSchemaRoot, corpusFixtures, object, shapeEntries } from './support/nativeCorpus.js';

type Inventory = {
  readonly advertisement: {
    readonly agentCapabilities: { readonly _meta?: Record<string, unknown> };
    readonly extensionMetadataKeys: readonly string[];
  };
  readonly groups: Readonly<Record<string, readonly string[]>> & {
    readonly requests: readonly string[];
    readonly reverse: readonly string[];
    readonly notifications: readonly string[];
    readonly controlledNotifications: readonly string[];
  };
};
const inventory = readGrokBuildFixture<Inventory>('v1.0.89/native-surface.json');
const all = new Set(Object.values(inventory.groups).flat());
const extensionPrefix = /^_?x\.ai\//u;
const extensionName = /^_?x\.ai\/\S+$/u;
const normalizeName = (name: string) => name.replace(/^_x\.ai\//u, 'x.ai/');

/** A vendor name can appear as a property, a method or a value in opaque metadata. */
function recordedNames(value: unknown) {
  const names = new Set<string>();
  for (const [path, entry] of shapeEntries(value)) {
    const key = path.at(-1);
    if (typeof key === 'string' && extensionPrefix.test(key)) names.add(normalizeName(key));
    if (typeof entry === 'string' && (key === 'method' || extensionName.test(entry))) names.add(normalizeName(entry));
  }
  return names;
}

function advertisedNames(value: unknown) {
  const { agentCapabilities, _meta } = object(value);
  const capabilities = object(agentCapabilities);
  const standardKeys = [...shapeEntries(capabilities)].flatMap(([path]) => {
    if (path.length === 0 || path[0] === '_meta' || path.some((key) => typeof key !== 'string')) return [];
    return [path[0] === 'sessionCapabilities' && path.length > 1 ? `session/${path.slice(1).join('.')}` : path.join('.')];
  });
  return new Set([
    ...recordedNames({ agentCapabilities, _meta }),
    ...standardKeys,
    ...Object.keys(object(capabilities._meta)),
    ...Object.keys(object(_meta)),
  ].map(normalizeName));
}

function missingDispositions(names: Iterable<string>, dispositions = all) {
  return [...new Set(names)].filter((name) => !dispositions.has(name)).sort();
}

function assertClassified(names: Iterable<string>) {
  assert.deepEqual(missingDispositions(names), []);
}

function assertEveryDeletionDetected(names: ReadonlySet<string>) {
  assertClassified(names);
  for (const name of names) {
    const incomplete = new Set(all);
    incomplete.delete(name);
    assert.deepEqual(missingDispositions(names, incomplete), [name]);
  }
}

function standardAcpMethods(): readonly string[] {
  const root = acpTransportSchemaRoot;
  return readdirSync(root, { recursive: true }).map(String).filter((file) => file.endsWith('protocol.generated.json'))
    .flatMap((file) => {
      const protocol = JSON.parse(readFileSync(new URL(file, root), 'utf8')) as { stable: unknown; unstable?: unknown };
      return [protocol.stable, protocol.unstable].flatMap((channel) =>
        ['agentMethods', 'clientMethods', 'protocolMethods'].flatMap((key) => {
          const names = object(channel)[key];
          return Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : [];
        }));
    });
}

const recordings = corpusFixtures().filter(({ file }) => !file.endsWith('/native-surface.json'));
const required = new Set([
  ...standardAcpMethods(),
  ...inventory.advertisement.extensionMetadataKeys,
  ...advertisedNames(inventory.advertisement),
  ...recordings.flatMap(({ fixture }) => [...recordedNames(fixture), ...advertisedNames(fixture.initialize)]),
]);

test('every recorded Grok capability key is assigned an inventory disposition', () => {
  assertClassified(required);
  assert.ok(!Object.hasOwn(inventory.groups, 'equivalent'), 'An alternate method needs independent native-effect evidence.');
  assert.equal(all.size, Object.values(inventory.groups).flat().length, 'Every name has one disposition.');
});

test('schema and recording coverage detects deletion of any witnessed disposition', (t) => {
  assertEveryDeletionDetected(required);
  t.diagnostic(`${required.size} independent disposition deletions caught`);
});

const binary = process.env.AGEN_AI_GROK_BUILD_BINARY ?? join(homedir(), '.grok', 'bin', 'grok');
test('every capability in the installed Grok initialize is classified', {
  skip: process.env.AGEN_AI_GROK_LIVE_INVENTORY !== '1' || !existsSync(binary)
    ? 'Opt in using AGEN_AI_GROK_LIVE_INVENTORY=1 with an installed Grok binary.' : false,
  timeout: 15_000,
}, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ms008-inventory-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const peer = spawn(binary, ['agent', 'stdio'], {
    cwd: home, env: { PATH: process.env.PATH, HOME: home, GROK_HOME: home }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = new Promise<void>((resolve) => peer.once('close', () => resolve()));
  const client = createAcpClient({ stdout: peer.stdout, stdin: peer.stdin, schemaChannel: 'unstable' });
  try {
    const initialized = await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, { timeoutMs: 10_000 });
    const names = advertisedNames(initialized);
    assert.ok(names.size > 0, 'Installed Grok did not return an initialize advertisement.');
    assertEveryDeletionDetected(names);
  } finally {
    await client.dispose();
    peer.kill();
    await exited;
  }
});

test('every implemented vendor method in the inventory is registered in its native direction', () => {
  const registry = createGrokBuildAcpExtensionRegistry();
  for (const [group, direction] of [['requests', 'outbound_request'], ['reverse', 'inbound_request'],
    ['notifications', 'inbound_notification']] as const) {
    for (const name of inventory.groups[group]) assert.ok(registry.get(direction, `_${name}`), name);
  }
  const controlled = createGrokBuildAcpExtensionRegistry({ observeQueue: true });
  for (const name of inventory.groups.controlledNotifications) {
    assert.ok(controlled.get('inbound_notification', `_${name}`), name);
    assert.ok(!registry.get('inbound_notification', `_${name}`), name);
  }
});

const source = process.env.AGEN_AI_GROK_VENDOR_SRC;
test('the inventory classifies wire names found in vendor source', {
  skip: !source ? 'Set AGEN_AI_GROK_VENDOR_SRC to the local vendor shell src directory.' : false,
}, (t) => {
  assert.ok(source && isAbsolute(source));
  const names = new Set<string>();
  const addVendorNames = (text: string) => {
    for (const match of text.matchAll(/"(_?x\.ai\/[\w./-]+)"/gu)) {
      const name = normalizeName(match[1]!);
      if (!name.endsWith('/') && name !== 'x.ai/foo' && name !== 'x.ai/queue/bogus') names.add(name);
    }
  };
  for (const file of readdirSync(source, { recursive: true }).map(String)) {
    if (!file.endsWith('.rs') || file.includes('test')) continue;
    addVendorNames(readFileSync(join(source, file), 'utf8'));
  }
  const mcpWire = join(source, '..', '..', 'xai-grok-mcp', 'src', 'wire.rs');
  const mcp = existsSync(mcpWire) ? readFileSync(mcpWire, 'utf8')
    : execFileSync('git', ['-C', source, 'show', 'HEAD:crates/codegen/xai-grok-mcp/src/wire.rs'], { encoding: 'utf8' });
  addVendorNames(mcp);
  assert.ok(names.size > 200, 'The vendor checkout must include the extension handlers.');
  const observed = new Set([...required, ...names]);
  assert.deepEqual([...all].filter((name) => !observed.has(name)).sort(), [], 'Every disposition needs independent evidence.');
  assertEveryDeletionDetected(observed);
  t.diagnostic(`All ${observed.size} disposition deletions caught with vendor source`);
});
