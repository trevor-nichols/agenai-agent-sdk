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
import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentProviderDriver } from '@agen-ai/agent-runtime';
import { parseClaudeCodeControlReceipt, type ClaudeCodeControlReceipt } from '@agen-ai/provider-claude-code';
import { createClaudeCodeControlledProvider, createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';
import { parseCodexControlReceipt, type CodexControlReceipt } from '@agen-ai/provider-codex';
import { createCodexControlledProvider, createCodexProviderDriver } from '@agen-ai/provider-codex/node';
import type { CursorControlReceipt } from '@agen-ai/provider-cursor';
import { createCursorControlledProvider } from '@agen-ai/provider-cursor/node';
import { loadCursorFixture } from '@agen-ai/provider-cursor/testing';
import { parseGrokBuildControlReceipt, type GrokBuildControlReceipt } from '@agen-ai/provider-grok-build';
import { createGrokBuildControlledProvider, createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';
import { createScriptedGrokBuildProcess } from '@agen-ai/provider-grok-build/testing';

import { structuredCursorFixture, verifyControls as cursorControls } from './cursor/controls.js';
import { collectCursorSelection } from './cursor/session.js';
import { verifyExamples } from './direct/index.js';
import { runClaudeCodeExample, signedInClaudeSources } from './examples/native-controls/claude-code.js';
import { runCodexExample } from './examples/native-controls/codex.js';
import { runCursorExample } from './examples/native-controls/cursor.js';
import { runGrokBuildExample } from './examples/native-controls/grok-build.js';
import { verifyStructuredControls } from './provider-claude-code/structured.js';
import { claudeFixture, signedInClaudeFixture, verifyControls as claudeControls } from './provider-claude-code/controls.js';
import { createWorkspacePeer, freshHomeConfig } from './provider-codex/example/peer.js';
import { collectTerminal, verifyControls as codexControls } from './provider-codex/example/verification.js';
import { grokFixture, grokTrial, verifyControls as grokControls } from './provider-grok-build/controls.js';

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

async function structuredCursor(workingDirectory: string, version: string) {
  const fixture = structuredCursorFixture(version);
  const records: CursorControlReceipt[] = [];
  let revision: string | undefined;
  const result = await runCursorExample({
    instanceId: parseAgentInstanceId('cursor-structured'), sessionId: parseAgentSessionId(randomUUID()), workingDirectory,
    text: fixture.text, model: fixture.model.id, runOptions: fixture.runOptions, output: fixture.output,
    create: readApproval => createCursorControlledProvider({ ...fixture.options, readApproval }),
    chooseVariant: row => row.variants.find(item => item.isMaxMode && item.params.some(pair => pair.value === 'xhigh')),
    handlers: { async onRequest() { throw new Error('Unexpected public Cursor request'); } },
    async review(proposal, output) {
      fixture.review(proposal, output);
      assert.equal(revision, undefined);
      assert.deepEqual(proposal.selection, { ...fixture.runOptions, model: fixture.model, mode: 'plan' });
      assert.equal(proposal.structuredOutput, 'turn');
      revision = proposal.revision;
      return true;
    },
    record(receipt) { records.push(receipt); },
  });
  assert.equal(result.outcome, 'completed');
  assert.equal(result.cleanupErrors.length, 0);
  assert.equal(records.length, 1);
  const receipt = fixture.verify(records[0]!, result.structuredOutput, workingDirectory);
  assert.ok(revision);
  assert.equal(receipt.proposalRevision, revision);
  return receipt;
}

async function codexPreferences(root: string) {
  const peer = createWorkspacePeer('preferences');
  const homePath = await directory(root, 'state');
  const workingDirectory = await directory(root, 'work');
  const config = join(homePath, 'config.toml');
  await writeFile(config, freshHomeConfig, { flag: 'wx', mode: 0o600 });
  const instanceId = parseAgentInstanceId('codex-preferences');
  const model = 'gpt-5.6-luna';
  const preferences = {
    summary: 'concise', verbosity: 'medium', webSearch: 'cached', shellTool: true, viewImage: false,
    imageGeneration: true, updatePlan: true, requestUserInput: true,
  } as const;
  // Synthetic private debug models stdout. The native serializer omits the true summary bit.
  const catalog = JSON.stringify({ models: [{
    slug: model, visibility: 'list', supported_in_api: true, default_reasoning_level: 'medium',
    supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }], input_modalities: ['text', 'image'],
    shell_type: 'unified_exec', support_verbosity: true, base_instructions: 'private-catalog-instructions',
  }] });
  const records: CodexControlReceipt[] = [];
  let reads = 0;
  let revision: string | undefined;
  const text = 'Complete the approved Codex task.';
  const result = await runCodexExample({
    instanceId, sessionId: parseAgentSessionId(randomUUID()), workingDirectory, model, reasoningEffort: 'low', preferences, text,
    options: {
      homePath, env: { HOME: root }, binaryPath: join(root, 'synthetic-codex'), spawn: peer.spawn,
      readAuthority: id => id === instanceId ? 'private-catalog-revision' : null,
      readModelCatalog(scope) {
        assert.deepEqual(scope, { instanceId, workingDirectory, version: '0.180.0', route: 'chatgpt' });
        reads++;
        return catalog;
      },
    },
    handlers: { async onRequest() { throw new Error('Unexpected Codex request'); } },
    async review(proposal) {
      assert.equal(revision, undefined);
      assert.deepEqual(proposal.selection, {
        ...preferences, model, reasoningEffort: 'low', access: { kind: 'sandbox', mode: 'workspace-write' },
        approvalPolicy: 'on-request', approvalsReviewer: 'user',
      });
      assert.ok(reads > 0);
      assert.deepEqual(peer.openings(), []);
      revision = proposal.revision;
      return true;
    },
    record(receipt) { records.push(receipt); },
  });
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(result.cleanupErrors, []);
  assert.equal(records.length, 1);
  const receipt = parseCodexControlReceipt(JSON.parse(JSON.stringify(records[0])));
  assert.ok(revision && reads >= 3);
  assert.equal(receipt.proposalRevision, revision);
  assert.doesNotMatch(JSON.stringify(receipt), /private-catalog|Complete the approved/u);
  assert.deepEqual(peer.featureTrace, ['thread/start', 'thread flags', 'thread flags', 'turn/start']);
  assert.deepEqual(peer.sessionDirectories, [workingDirectory]);
  assert.equal(peer.openings().length, 1);
  const { serviceName, historyMode, ...opening } = peer.openings()[0]!;
  assert.equal(typeof serviceName, 'string');
  assert.ok(historyMode === undefined || historyMode === 'legacy');
  assert.deepEqual(opening, {
    model, sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user',
    config: {
      model_verbosity: 'medium', web_search: 'cached', 'features.shell_tool': true, 'features.view_image': false,
      'features.image_generation': true, 'tools.update_plan.enabled': true, 'tools.experimental_request_user_input.enabled': true,
    },
  });
  assert.deepEqual(peer.tasks(), [{
    input: [{ type: 'text', text }], cwd: workingDirectory, threadId: receipt.ids.sessionId, model, effort: 'low',
    summary: 'concise', approvalPolicy: 'on-request', approvalsReviewer: 'user',
  }]);
  assert.deepEqual(peer.configWrites(), []);
  assert.equal(await readFile(config, 'utf8'), freshHomeConfig);
  assert.ok(peer.closed());
  return receipt;
}

async function signedInClaude(root: string) {
  const fixture = await signedInClaudeFixture(root);
  const registration = signedInClaudeSources(fixture.approvedSources);
  const options = { ...fixture.options, ...registration, sourcePolicy: {
    ...registration.sourcePolicy, mcpServersDelivery: 'initialize', settingsDelivery: 'argv',
  } as const };
  // An otherwise valid signed-in approval must fail on the key route before discovery.
  assert.throws(() => createClaudeCodeControlledProvider({
    ...options, credentials: { apiKey: randomUUID() }, version: 1, readApproval: () => null,
  }), TypeError);
  const records: ClaudeCodeControlReceipt[] = [];
  let revision: string | undefined;
  const result = await runClaudeCodeExample({
    options, model: fixture.model, effort: 'low', workingDirectory: fixture.workingDirectory,
    instanceId: parseAgentInstanceId('claude-signed-in'), sessionId: parseAgentSessionId(randomUUID()),
    text: fixture.text,
    handlers: { async onRequest() { throw new Error('Unexpected Claude request'); } },
    async review(proposal) {
      fixture.checkPrivacy(proposal.selection);
      assert.deepEqual(proposal.selection, {
        ...options.sourcePolicy, model: fixture.model, effort: 'low', permissionMode: 'default',
      });
      assert.equal(revision, undefined);
      revision = proposal.revision;
      assert.equal((await fixture.cli.inputs()).length, 0);
      return true;
    },
    record(receipt) { records.push(receipt); },
  });
  assert.equal(result.outcome, 'completed');
  assert.equal(result.cleanupErrors.length, 0);
  assert.equal(records.length, 1);
  fixture.checkPrivacy([result.beforeClose, ...records]);
  const receipt = parseClaudeCodeControlReceipt(JSON.parse(JSON.stringify(records[0])));
  assert.ok(revision);
  assert.equal(receipt.proposalRevision, revision);
  await fixture.checkWire();
  const inputs = await fixture.cli.inputs();
  assert.equal(inputs.length, 1);
  assert.equal(receipt.ids.sessionId, inputs[0]?.session_id);
  assert.equal(receipt.ids.requestId, inputs[0]?.uuid);
  return receipt;
}

async function signedInGrok(root: string) {
  const trial = await grokTrial(root, 'assigned', 'harness-login');
  const sessionId = parseAgentSessionId(randomUUID());
  const text = 'Complete the approved isolated Grok Trial.';
  const records: GrokBuildControlReceipt[] = [];
  let revision: string | undefined;
  const result = await runGrokBuildExample({
    options: trial.options, model: trial.model, effortId: trial.effort, launchOptions: { tools: ['read_file', 'grep'] },
    instanceId: parseAgentInstanceId('grok-signed-in'), sessionId, workingDirectory: trial.workingDirectory, text,
    handlers: { async onRequest() { throw new Error('Unexpected Grok request'); } },
    async review(proposal) {
      assert.equal(revision, undefined);
      assert.deepEqual(proposal.selection, trial.selection);
      assert.equal(trial.cli.launches.length, 1);
      assert.deepEqual(trial.cli.closed, trial.cli.opened);
      assert.ok(!trial.cli.received.some(frame => frame.method === 'session/prompt'));
      revision = proposal.revision;
      return true;
    },
    record(receipt) { records.push(receipt); },
  });
  assert.equal(result.outcome, 'completed');
  assert.equal(result.cleanupErrors.length, 0);
  assert.equal(records.length, 1);
  const receipt = parseGrokBuildControlReceipt(JSON.parse(JSON.stringify(records[0])));
  assert.ok(revision);
  assert.equal(receipt.proposalRevision, revision);
  await trial.verify(receipt, sessionId, text);
  return receipt;
}

async function controls(root: string, version: string) {
  const codex = await directory(root, 'codex');
  const workspace = await directory(codex, 'work');
  const verified = await collectTerminal(codex, workspace);
  const codexV1 = verified.terminal.evidence;
  assert.ok(codexV1);
  const completed = await codexControls(codex, workspace, 'matched');
  const alias = await codexControls(codex, workspace, 'alias');
  const refused = await codexControls(codex, workspace, 'dropped');
  const fresh = await codexControls(codex, await directory(codex, 'fresh'), 'fresh');
  const preferences = await codexPreferences(await directory(codex, 'preferences'));
  const cursor = await cursorControls(await directory(root, 'cursor'), version);
  const conflict = await cursorControls(await directory(root, 'cursor-conflict'), version, true);
  const structured = await structuredCursor(await directory(root, 'cursor-structured'), version);
  const claude = await claudeControls(await directory(root, 'claude'), 'low');
  await verifyStructuredControls(await directory(root, 'claude-structured'));
  const changedEffort = await claudeControls(await directory(root, 'claude-changed'), 'high');
  const signedIn = await signedInClaude(await directory(root, 'claude-signed-in'));
  const grok = await grokControls(await directory(root, 'grok'), 'matched');
  const changedModel = await grokControls(await directory(root, 'grok-changed'), 'changed');
  const assigned = await grokControls(await directory(root, 'grok-assigned'), 'assigned');
  const grokLogin = await signedInGrok(await directory(root, 'grok-signed-in'));
  return {
    codexV1, codex: { completed, refused, fresh, preferences, alias },
    cursor: { ...cursor.receipts, conflict: conflict.receipts.completed, structured },
    claude: { completed: claude.receipt, refused: changedEffort.receipt, signedIn },
    grok: { completed: grok.receipt, refused: changedModel.receipt, assigned: assigned.receipt, signedIn: grokLogin },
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
