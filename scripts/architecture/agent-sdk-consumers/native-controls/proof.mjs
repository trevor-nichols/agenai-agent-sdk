// ------------------------------------------------------------------------------------------------
//                proof.mjs - Focused two-install proof over one inspected native controls archive set
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { parse } from 'yaml';
import { packedOverridesSource } from '../dependency-baseline.mjs';
import { digest, filename, inspectArchives, inspectInstall, physicalFile, sdk, version } from './integrity.mjs';
import { checkCases, collectEvidence, peers } from './verify.mjs';

const write = (file, content) => writeFile(file, content, { flag: 'wx' });
const json = value => JSON.stringify(value, null, 2) + '\n';

async function provenance({ repoRoot, run, packages }) {
  const lockSha256 = digest(await physicalFile(join(repoRoot, 'pnpm-lock.yaml')));
  const exported = join(repoRoot, '.agenai-export.json');
  if (await lstat(exported).catch(error => { if (error.code !== 'ENOENT') throw error; })) {
    const bytes = await physicalFile(exported);
    const manifest = JSON.parse(bytes);
    assert.equal(manifest.schemaVersion, 1);
    assert.deepEqual(manifest.packages.map(item => item.packageName).sort(), packages.map(item => item.name).sort());
    assert.match(manifest.sourceRevision, /^[a-f0-9]{40}$/u);
    return { kind: 'export', revision: manifest.sourceRevision, manifestSha256: digest(bytes), lockSha256 };
  }
  const root = JSON.parse(await physicalFile(join(repoRoot, 'package.json')));
  assert.ok(root.private && root.scripts?.['agent-sdk:export'], 'Missing SDK export provenance');
  const git = async args => (await run('git', args, { cwd: repoRoot })).stdout.trim();
  assert.equal(await git(['rev-parse', '--show-toplevel']), repoRoot);
  const revision = await git(['rev-parse', 'HEAD']);
  const dirty = Boolean(await git(['status', '--porcelain', '--untracked-files=normal']));
  return { kind: 'workspace', revision, dirty, lockSha256 };
}

async function copySources(directory, publicExamples) {
  const here = import.meta.dirname;
  async function copy(base, file, target = file) {
    const destination = join(directory, target);
    await mkdir(dirname(destination), { recursive: true });
    await write(destination, await physicalFile(join(base, file)));
  }
  for (const file of ['proof.ts', 'replay.ts']) await copy(here, file);
  for (const file of await readdir(join(here, 'direct'), { recursive: true })) {
    if (file.endsWith('.ts')) await copy(here, join('direct', file));
  }
  for (const file of [
    'cursor/controls.ts', 'cursor/session.ts', 'provider-claude-code/controls.ts', 'provider-claude-code/structured.ts',
    'provider-grok-build/controls.ts',
    ...['peer', 'replay', 'verification', 'version'].map(name => 'provider-codex/example/' + name + '.ts'),
  ]) await copy(dirname(here), file);
  for (const file of await readdir(join(publicExamples, 'native-controls'))) {
    if (file.endsWith('.ts')) await copy(publicExamples, join('native-controls', file), join('examples/native-controls', file));
  }
  await copy(dirname(here), 'agent-host/offline-guard.mjs', 'offline-guard.mjs');
}

export async function verifyInstallLock(directory, root) {
  const lock = parse((await physicalFile(join(directory, 'pnpm-lock.yaml'))).toString(), { maxAliasCount: 0 });
  assert.equal(lock.lockfileVersion, '9.0');
  assert.deepEqual(Object.keys(lock.importers), ['.']);
  const keys = sdk.map(name => name + '@file:../packs/' + filename(name));
  const selected = Object.keys(lock.packages).filter(key => key.startsWith('@agen-ai/') || key.includes('file:'));
  assert.deepEqual(selected.sort(), keys.sort(), 'Expected one local archive selector per SDK package');
  for (const name of sdk) {
    const selector = 'file:../packs/' + filename(name);
    const entry = lock.packages[name + '@' + selector];
    assert.equal(entry.version, version);
    const archive = await physicalFile(join(root, 'packs', filename(name)));
    assert.equal(entry.resolution.tarball, selector);
    assert.equal(entry.resolution.integrity, 'sha512-' + createHash('sha512').update(archive).digest('base64'));
    const installed = lock.importers['.'].dependencies[name].version;
    assert.equal(installed.split('(')[0], selector, 'Installed SDK reference must be the local archive');
  }
}

async function install({ run, tempRoot, repoRoot, publicExamplesRoot }, key) {
  const directory = join(tempRoot, key === 'latest' ? 'consumer' : 'floor');
  await mkdir(directory);
  const archives = Object.fromEntries(sdk.map(name => [name, 'file:' + join(tempRoot, 'packs', filename(name))]));
  await write(join(directory, 'package.json'), json({
    name: 'agent-sdk-native-controls-' + key, version: '1.0.0', private: true, type: 'module',
    packageManager: 'pnpm@11.7.0', engines: { node: '>=22.0.0' },
    dependencies: {
      ...archives, ...peers[key], zod: '4.4.3', '@anthropic-ai/sdk': '0.113.0', '@modelcontextprotocol/sdk': '1.29.0',
    },
    devDependencies: { '@types/node': '24.10.1', typescript: '5.9.3' },
  }));
  await write(join(directory, '.pnpmfile.cjs'), packedOverridesSource(archives));
  await write(join(directory, 'pnpm-workspace.yaml'), 'packages: []\nautoInstallPeers: false\n');
  await write(join(directory, 'tsconfig.json'), json({
    compilerOptions: {
      module: 'NodeNext', moduleResolution: 'NodeNext', target: 'ES2022', lib: ['ES2024', 'DOM'], types: ['node'],
      strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, rootDir: '.', outDir: 'dist',
      // Keep strict consumer code while allowing Cursor's explicit undefined members in its published stubs.
      skipLibCheck: true,
    },
    include: ['**/*.ts'], exclude: ['dist', 'node_modules'],
  }));
  await copySources(directory, resolve(repoRoot, publicExamplesRoot));
  await run('pnpm', ['install', '--ignore-scripts', '--prefer-offline'], { cwd: directory });
  await verifyInstallLock(directory, tempRoot);
  const installed = await inspectInstall(tempRoot, directory, peers[key]);
  // Native providers can discover project files above a workspace, including a user's home directory.
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'agenai-controls-example-'));
  try {
    const env = { HOME: scratch, TMPDIR: scratch, PATH: dirname(process.execPath) + ':/usr/bin:/bin' };
    const execute = async args => run(process.execPath, args, { cwd: directory, env, timeoutMs: 120_000 });
    await execute(['node_modules/typescript/bin/tsc', '--project', 'tsconfig.json']);
    const args = ['--import', './offline-guard.mjs', 'dist/proof.js', ...(key === 'floor' ? ['--floor'] : [])];
    const result = JSON.parse((await execute(args)).stdout);
    checkCases(key, result);
    await write(join(directory, 'result.json'), json(result));
    if (key === 'latest') {
      const permission = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
      const replay = await run(process.execPath, [
        permission, '--allow-fs-read=' + directory, join(directory, 'dist/replay.js'),
      ], { cwd: tempRoot, env: {}, timeoutMs: 60_000 });
      const checked = JSON.parse(replay.stdout);
      checkCases('replay', checked);
      await write(join(directory, 'replay.json'), json(checked));
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return installed;
}

export async function runNativeControlsConsumer(context) {
  const { repoRoot, tempRoot, artifacts, packages } = context;
  assert.equal(await realpath(tempRoot), tempRoot);
  assert.ok(tempRoot !== repoRoot && !tempRoot.startsWith(repoRoot + sep));
  const checksums = await inspectArchives(tempRoot, packages);
  assert.deepEqual(artifacts.map(({ manifest, tarballPath }) => ({
    name: manifest.name, version: manifest.version, tarballPath,
  })), packages.map(({ name, version }) => ({ name, version, tarballPath: join(tempRoot, 'packs', filename(name)) })));
  const source = await provenance(context);
  await write(join(tempRoot, 'packages.sha256'), checksums);
  await write(join(tempRoot, 'source.json'), json({ source, node: process.version }));
  const latest = await install(context, 'latest');
  const floor = await install(context, 'floor');
  const report = await collectEvidence(tempRoot, { source, packages, node: process.version });
  for (const [key, before] of Object.entries({ latest, floor })) {
    assert.equal(report[key].sha256, before.sha256, 'Installed files changed while running ' + key);
    assert.equal(report[key].lockSha256, before.lockSha256, 'Install lock changed while running ' + key);
  }
  const pending = join(tempRoot, 'native-controls.pending');
  await write(pending, json(report));
  await rename(pending, join(tempRoot, 'native-controls.json'));
  return report;
}
