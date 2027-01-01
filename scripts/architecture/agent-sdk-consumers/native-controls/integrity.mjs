// ------------------------------------------------------------------------------------------------
//                integrity.mjs - Verify archive and installed bytes without loading package code
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, readlink, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative, sep } from 'node:path';

export const version = '0.5.5';
export const drivers = ['codex', 'cursor', 'claude-code', 'grok-build'].map(name => '@agen-ai/provider-' + name);
export const sdk = [...drivers, ...['agent-host', 'agent-protocol', 'agent-runtime', 'acp-transport', 'provider-kit', 'validation']
  .map(name => '@agen-ai/' + name)].sort();
const family = [...sdk, ...['agent-history', 'agent-orchestration', 'provider-acp', 'acp-registry', 'provider-opencode', 'sandbox', 'sandbox-docker']
  .map(name => '@agen-ai/' + name)].sort();
export const filename = name => name.slice(1).replace('/', '-') + '-' + version + '.tgz';
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function physicalFile(file) {
  assert.ok((await lstat(file)).isFile(), 'Expected a regular file');
  assert.equal(await realpath(file), file, 'Proof files must use physical paths');
  return readFile(file);
}

export async function inspectArchives(root, packages) {
  assert.deepEqual(packages.map(item => item.name).sort(), family, 'Wrong SDK archive inventory');
  const directory = join(root, 'packs');
  assert.deepEqual((await readdir(directory)).sort(), family.map(filename).sort(), 'Wrong packs directory inventory');
  const lines = [];
  for (const item of packages) {
    const archive = filename(item.name);
    const bytes = await physicalFile(join(directory, archive));
    assert.ok(bytes.length > 0);
    assert.deepEqual(item, { name: item.name, version, sha256: digest(bytes) }, 'Archive identity mismatch for ' + item.name);
    lines.push(archive);
  }
  const hashes = new Map(packages.map(item => [filename(item.name), item.sha256]));
  return lines.sort().map(file => hashes.get(file) + '  packs/' + file + '\n').join('');
}

// GNU tar and bsdtar print different owner columns. Compare every regular file in archive order,
// using its exact size to split the payload. No extraction into a retained consumer.
async function compareArchive(directory, archive) {
  const tar = mode => execFileSync('/usr/bin/tar', [mode, archive], {
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, maxBuffer: 64 * 1024 * 1024,
    timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const listing = tar('-tvzf').toString('utf8').trimEnd().split('\n');
  const bytes = tar('-xOzf');
  const files = new Set();
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    assert.ok(entry.isFile(), 'Unexpected non-file in installed SDK');
    files.add(relative(directory, join(entry.parentPath, entry.name)));
  }
  let offset = 0;
  for (const line of listing) {
    const row = /^-\S+\s+(?:\d+\s+\S+\s+\S+|\S+)\s+(\d+)\s+.+\s+package\/(.+)$/u.exec(line);
    assert.ok(row && files.delete(row[2]), 'Unexpected or duplicate archive member');
    const end = offset + Number(row[1]);
    assert.ok(end <= bytes.length && (await readFile(join(directory, row[2]))).equals(bytes.subarray(offset, end)),
      'Installed bytes differ from archive for ' + row[2]);
    offset = end;
  }
  assert.equal(offset, bytes.length);
  assert.equal(files.size, 0, 'Unpacked SDK contains extra files');
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Include all peer, compiler and transitive files, not just entrypoints. Links must stay in this install.
export async function inventory(modules) {
  const entries = [];
  const installed = [];
  for (const entry of await readdir(modules, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = join(entry.parentPath, entry.name);
    const key = relative(modules, file);
    if (entry.isSymbolicLink()) {
      assert.ok((await realpath(file)).startsWith(modules + sep), 'Installed link escapes consumer');
      entries.push([key, 'link', await readlink(file)]);
      continue;
    }
    assert.ok(entry.isFile(), 'Non-regular installed file');
    const stat = await lstat(file);
    const sha256 = stat.size > 8 * 1024 * 1024 ? await hashFile(file) : digest(await readFile(file));
    entries.push([key, stat.mode & 0o777, sha256]);
    if (/^\.pnpm\/[^/]+\/node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/u.test(key)) {
      const { name, version } = JSON.parse(await readFile(file, 'utf8'));
      assert.ok(name && version && !name.startsWith('@agenai/'), 'Invalid package in consumer');
      installed.push({ name, version, file: key });
    }
  }
  const sdkNames = installed.filter(({ name }) => name.startsWith('@agen-ai/')).map(({ name }) => name);
  assert.deepEqual(sdkNames.sort(), sdk, 'Duplicate or missing installed SDK package');
  entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  installed.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  return { installed, fileCount: entries.length, sha256: digest(JSON.stringify(entries)) };
}

export async function inspectInstall(root, directory, peers) {
  const modules = join(directory, 'node_modules');
  assert.equal(await realpath(modules), modules);
  const manifest = JSON.parse(await physicalFile(join(directory, 'package.json')));
  const sdkRoots = new Map();
  assert.deepEqual((await readdir(join(modules, '@agen-ai'))).sort(), sdk.map(name => name.slice(9)));
  for (const [name, expected] of Object.entries(peers)) {
    const peer = await realpath(join(modules, name));
    assert.ok(peer.startsWith(join(modules, '.pnpm') + sep));
    const actual = JSON.parse(await physicalFile(join(peer, 'package.json')));
    assert.equal(actual.name, name);
    assert.equal(actual.version, expected, 'Wrong peer version');
    assert.equal(manifest.dependencies[name], expected);
  }
  const graph = {};
  for (const name of sdk) {
    const archive = join(root, 'packs', filename(name));
    assert.equal(manifest.dependencies[name], 'file:' + archive);
    const location = await realpath(join(modules, name));
    assert.ok(location.startsWith(join(modules, '.pnpm') + sep), 'SDK installed outside the consumer store');
    await compareArchive(location, archive);
    const file = join(location, 'package.json');
    const pkg = JSON.parse(await physicalFile(file));
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, version);
    sdkRoots.set(name, file);
    graph[name] = Object.keys(pkg.dependencies ?? {}).filter(edge => edge.startsWith('@agen-ai/')).sort();
    for (const edge of graph[name]) assert.equal(pkg.dependencies[edge], '^' + version);
    for (const peer of Object.keys(pkg.peerDependencies ?? {})) {
      assert.ok(Object.hasOwn(peers, peer));
      const resolved = await realpath(join(location, '../../', peer));
      assert.equal(resolved, await realpath(join(modules, peer)), 'Borrowed vendor peer');
    }
  }
  const reachable = new Set([...drivers, '@agen-ai/agent-host']);
  for (const name of reachable) {
    const resolver = createRequire(sdkRoots.get(name));
    for (const edge of graph[name]) {
      assert.equal(resolver.resolve(edge + '/package.json'), sdkRoots.get(edge), 'Borrowed SDK dependency');
      reachable.add(edge);
    }
  }
  assert.deepEqual([...reachable].sort(), sdk);
  return { peers, graph, ...await inventory(modules), lockSha256: digest(await physicalFile(join(directory, 'pnpm-lock.yaml'))) };
}
