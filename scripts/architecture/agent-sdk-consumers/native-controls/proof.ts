// ------------------------------------------------------------------------------------------------
//                proof.ts - Installed host and registry examples with disposable local peers
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import type { AgentProviderDriver } from '@agen-ai/agent-runtime';
import { createClaudeCodeControlledProvider, createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';
import { createCodexControlledProvider, createCodexProviderDriver } from '@agen-ai/provider-codex/node';
import { createCursorControlledProvider } from '@agen-ai/provider-cursor/node';
import { loadCursorFixture } from '@agen-ai/provider-cursor/testing';
import { createGrokBuildControlledProvider, createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';
import { createScriptedGrokBuildProcess } from '@agen-ai/provider-grok-build/testing';

import { verifyControls as cursorControls } from './cursor/controls.js';
import { collectCursorSelection } from './cursor/session.js';
import { verifyExamples } from './direct/index.js';
import { claudeFixture, verifyControls as claudeControls } from './provider-claude-code/controls.js';
import { createWorkspacePeer } from './provider-codex/example/peer.js';
import { collectTerminal, verifyControls as codexControls } from './provider-codex/example/verification.js';
import { grokFixture, verifyControls as grokControls } from './provider-grok-build/controls.js';

async function directory(root: string, name: string) {
  const path = join(root, name);
  await mkdir(path, { mode: 0o700 });
  return path;
}

// An ordinary provider may accept unknown options. Require the opt-in function itself at link time.
async function versions(root: string) {
  for (const [name, prefix] of [
    ['codex', 'Codex'], ['cursor', 'Cursor'], ['claude-code', 'ClaudeCode'], ['grok-build', 'GrokBuild'],
  ] as const) {
    const legacy = await directory(root, name);
    const specifier = `@agen-ai/provider-${name}`;
    const factory = `create${prefix}ControlledProvider`;
    await writeFile(join(legacy, 'package.json'), JSON.stringify({
      name: specifier, version: '0.5.4', type: 'module', exports: { './node': './node.js' },
    }));
    await writeFile(join(legacy, 'node.js'), `
      export function create${prefix}ProviderDriver() { throw Error('Unexpected legacy launch'); }
      throw Error('Unexpected evaluation of legacy driver');
    `);
    const probe = join(legacy, 'probe.js');
    await writeFile(probe, `import { ${factory} } from '${specifier}/node'; ${factory}().driver.materialize();`);
    await assert.rejects(import(pathToFileURL(probe).href), { name: 'SyntaxError', message: new RegExp(factory) });
  }

  const callbacks = { readAuthority: () => null, readApproval: () => null };
  const processOptions = { env: { HOME: root }, credentials: 'harness-login' } as const;
  const claude = {
    ...processOptions, configDir: root, pathToClaudeCodeExecutable: join(root, 'claude'),
    sourcePolicy: { settingSources: [], strictMcpConfig: true, mcpServers: 'empty' },
  } as const;
  const grok = { ...processOptions, homePath: root, binaryPath: join(root, 'grok'), clientInfo: { name: 'proof', version: '1' } };
  const unsupported = { name: 'TypeError', message: /version 1/u };
  // @ts-expect-error An unknown version must fail at both the declaration and runtime boundaries.
  assert.throws(() => createCodexControlledProvider({ ...callbacks, version: 2 }), unsupported);
  // @ts-expect-error No silent downgrade to ordinary Local.
  assert.throws(() => createCursorControlledProvider({ ...callbacks, version: 2 }), unsupported);
  // @ts-expect-error The otherwise complete Claude options cannot authorize an unknown contract.
  assert.throws(() => createClaudeCodeControlledProvider({ ...callbacks, ...claude, version: 2 }), unsupported);
  // @ts-expect-error The otherwise complete Grok options cannot authorize an unknown contract.
  assert.throws(() => createGrokBuildControlledProvider({ ...callbacks, ...grok, version: 2 }), unsupported);
}

async function ordinary(driver: AgentProviderDriver, cwd: string, driverConfiguration = {}) {
  const instanceId = parseAgentInstanceId('ordinary-local');
  const host = await createAgentHost({
    drivers: [driver], instances: [{ instanceId, providerKey: driver.providerKey, driverConfiguration }],
  });
  try {
    const session = await host.openSession({ instanceId, cwd });
    try {
      assert.equal((await session.run('Complete the scripted ordinary turn.')).outcome, 'completed');
    } finally { await session.close(); }
  } finally { await host.dispose(); }
}

async function defaults(root: string) {
  // Load both real peers even for the lower bound. No SDK login or network operation is requested.
  const cursor = await import('@cursor/sdk');
  assert.equal(typeof cursor.Agent.create, 'function');
  assert.equal(typeof cursor.Cursor.models.list, 'function');
  assert.equal(typeof (await import('@anthropic-ai/claude-agent-sdk')).query, 'function');
  const manifest = findPackageJSON('@cursor/sdk', import.meta.url);
  assert.ok(manifest);
  const { version, name } = JSON.parse(await readFile(manifest, 'utf8')) as { version: string; name: string };
  assert.equal(name, '@cursor/sdk');
  assert.ok(version);
  // The ordinary v1 peer replays its recorded login surface. Fresh controls use the installed version.
  const { terminal } = await collectCursorSelection(await directory(root, 'cursor'), (await loadCursorFixture()).version);
  assert.ok(terminal.evidence);

  const codex = await directory(root, 'codex');
  const peer = createWorkspacePeer();
  await ordinary(createCodexProviderDriver({
    spawn: peer.spawn, binaryPath: join(codex, 'codex'), homePath: codex, env: { HOME: codex },
  }), codex, { catalogWorkingDirectory: codex });
  assert.equal(peer.tasks().length, 1);
  assert.equal(peer.closed(), true);

  const claude = await directory(root, 'claude');
  const cli = await claudeFixture(claude, 'low');
  await ordinary(createClaudeCodeProviderDriver({
    pathToClaudeCodeExecutable: cli.command, configDir: claude, credentials: { apiKey: randomUUID() },
    env: { HOME: claude, PATH: dirname(process.execPath) },
  }), claude);
  assert.equal((await cli.inputs()).length, 1);

  const grok = await directory(root, 'grok');
  const { binaryPath } = await grokFixture(grok, 'xai.api_key', grok);
  const acp = createScriptedGrokBuildProcess({});
  await ordinary(createGrokBuildProviderDriver({
    processFactory: acp.processFactory, binaryPath, catalogWorkingDirectory: grok,
    credentials: { apiKey: randomUUID() }, env: { HOME: grok },
  }), grok);
  assert.equal(acp.received.filter(frame => frame.method === 'session/prompt').length, 1);
  return { version, cursorV1: terminal.evidence };
}

async function controls(root: string, version: string) {
  const codex = await directory(root, 'codex');
  const workspace = await directory(codex, 'work');
  const verified = await collectTerminal(codex, workspace);
  const codexV1 = verified.terminal.evidence;
  assert.ok(codexV1);
  const completed = await codexControls(codex, workspace, 'matched');
  const refused = await codexControls(codex, workspace, 'dropped');
  const fresh = await codexControls(codex, await directory(codex, 'fresh'), 'fresh');
  const cursor = await cursorControls(await directory(root, 'cursor'), version);
  const conflict = await cursorControls(await directory(root, 'cursor-conflict'), version, true);
  const claude = await claudeControls(await directory(root, 'claude'), 'low');
  const changedEffort = await claudeControls(await directory(root, 'claude-changed'), 'high');
  const grok = await grokControls(await directory(root, 'grok'), 'matched');
  const changedModel = await grokControls(await directory(root, 'grok-changed'), 'changed');
  const assigned = await grokControls(await directory(root, 'grok-assigned'), 'assigned');
  return {
    codexV1, codex: { completed, refused, fresh }, cursor: { ...cursor.receipts, conflict: conflict.receipts.completed },
    claude: { completed: claude.receipt, refused: changedEffort.receipt },
    grok: { completed: grok.receipt, refused: changedModel.receipt, assigned: assigned.receipt },
  };
}

export type Fixtures = Awaited<ReturnType<typeof controls>> & Pick<Awaited<ReturnType<typeof defaults>>, 'cursorV1'>;

const floor = process.argv[2] === '--floor';
assert.deepEqual(process.argv.slice(2), floor ? ['--floor'] : []);
const root = await realpath(await mkdtemp(join(tmpdir(), 'native-controls-')));
const directCases: string[] = [];
try {
  // The scripted Claude executable uses CommonJS even if TMPDIR is under an ESM project.
  await writeFile(join(root, 'package.json'), '{"type":"commonjs"}', { flag: 'wx' });
  const { version, cursorV1 } = await defaults(await directory(root, 'defaults'));
  if (!floor) {
    await versions(await directory(root, 'legacy'));
    const fixtures = { ...await controls(await directory(root, 'controls'), version), cursorV1 };
    directCases.push(...await verifyExamples(await directory(root, 'examples'), version));
    const payload = JSON.stringify(fixtures);
    assert.ok(!payload.includes(root));
    await writeFile(new URL('./receipts.json', import.meta.url), payload, { flag: 'wx', mode: 0o600 });
  }
} finally { await rm(root, { recursive: true, force: true }); }

process.stdout.write(JSON.stringify({ cases: floor ? ['native-controls-floor-defaults'] : [
  'native-controls-defaults', 'native-controls-versions', 'native-controls-v1', 'native-controls-codex',
  'native-controls-cursor', 'native-controls-claude-code', 'native-controls-grok-build', 'native-controls-examples',
  ...directCases,
] }));
