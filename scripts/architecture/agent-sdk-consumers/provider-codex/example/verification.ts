// ------------------------------------------------------------------------------------------------
//                verification.ts - Verified admission, refusal and offline replay from installed public entrypoints
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId, parseAgentSessionId, type AgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentProviderEventOutput } from '@agen-ai/agent-runtime';
import { CODEX_PROVIDER_KEY, parseCodexControlReceipt } from '@agen-ai/provider-codex';
import {
  createCodexControlledProvider, createCodexProviderDriver, createVerifiedCodexProvider, type CodexApproval,
} from '@agen-ai/provider-codex/node';
import type { ControlApproval } from '@agen-ai/provider-kit';

import { createWorkspacePeer, freshHomeConfig } from './peer.js';
import type { JournalRecord } from './replay.js';
import { ordinary } from './version.js';

// Run the same compiled named import against a separate pre-marker module. It must fail at link time.
async function rejectLegacyModule(root: string) {
  const directory = join(root, 'pre-marker');
  await mkdir(directory);
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    name: '@agen-ai/provider-codex', type: 'module', version: '0.5.3', exports: { './node': './node.js' },
  }));
  await writeFile(join(directory, 'node.js'), 'export function createCodexProviderDriver() { throw Error("Unexpected launch"); }');
  const fixture = join(directory, 'version.js');
  await copyFile(new URL('./version.js', import.meta.url), fixture);
  await assert.rejects(import(pathToFileURL(fixture).href), { name: 'SyntaxError', message: /CODEX_VERIFICATION_VERSION/u });
}

const instanceId = parseAgentInstanceId('codex-verified');
const model = 'gpt-5.6-luna';
const reasoningEffort = 'low';

export async function collectTerminal(root: string, cwd: string): Promise<JournalRecord> {
  const homePath = join(root, 'verified-home');
  await mkdir(homePath);
  const { peer, sessionReads, spawn, tasks, closed } = createWorkspacePeer();
  const approvals = new Map<AgentSessionId, CodexApproval>();
  const controller = createVerifiedCodexProvider({
    binaryPath: join(root, 'synthetic-codex'), homePath, env: { HOME: root }, spawn,
    readAuthority: (id) => id === instanceId ? 'launch-revision' : null,
    readApproval: (scope) => scope.instanceId === instanceId && scope.workingDirectory === cwd
      ? approvals.get(scope.sessionId) ?? null : null,
  });
  const definition = { providerKey: CODEX_PROVIDER_KEY, instanceId, driverConfiguration: { catalogWorkingDirectory: cwd } };
  const discover = () => controller.discover({ instanceId, workingDirectory: cwd });
  const direct = await controller.driver.materialize(definition);
  try {
    assert.equal((await discover()).kind, 'verified');
  } finally {
    await direct.dispose();
  }
  assert.deepEqual(await discover(), { kind: 'unavailable', reason: 'instance_unavailable' });

  const host = await createAgentHost({ drivers: [controller.driver], instances: [definition] });
  async function approvedSession(sessionId: AgentSessionId) {
    const discovered = await discover();
    assert.equal(discovered.kind, 'verified');
    assert.equal(discovered.route, 'chatgpt');
    const field = discovered.catalog.fields.find((candidate) => candidate.key === 'model');
    assert.equal(field?.fieldKind, 'single_select');
    const efforts = field.options.find((option) => option.optionId === model)
      ?.dependentOptions?.find((entry) => entry.fieldKey === 'reasoning_effort');
    assert.ok(efforts?.options.some((option) => option.optionId === reasoningEffort));
    approvals.set(sessionId, { binding: discovered.binding, model, reasoningEffort, expiresAtMs: Date.now() + 60_000 });
    const session = await host.openSession({ instanceId, sessionId, cwd, configuration: { model, reasoning_effort: reasoningEffort } });
    assert.equal(session.sessionId, sessionId);
    return session;
  }

  try {
    const refusedId = parseAgentSessionId('codex-refused');
    const refused = await approvedSession(refusedId);
    try {
      peer.workspace = 'workspace-two';
      await assert.rejects(refused.run('Never send this.'), { code: 'agent_host_provider_failed' });
      assert.ok(sessionReads.includes('workspace-two'));
      assert.equal(tasks().length, 0);
    } finally {
      await refused.close();
      approvals.delete(refusedId);
    }

    peer.workspace = 'workspace-one';
    const sessionId = parseAgentSessionId('codex-checked');
    const session = await approvedSession(sessionId);
    const terminals: AgentProviderEventOutput[] = [];
    try {
      const prompt = 'Write parser tests.';
      const result = await session.run(prompt, { onOutput(output) {
        if (output.kind === 'event' && output.event.type === 'turn.completed') terminals.push(output);
      } });
      assert.equal(terminals.length, 1);
      assert.deepEqual(tasks().map((task) => [task?.model, task?.effort, task?.input]),
        [[model, reasoningEffort, [{ type: 'text', text: prompt }]]]);
      return { sessionId, result, model, reasoningEffort, terminal: terminals[0]! };
    } finally {
      await session.close();
    }
  } finally {
    approvals.clear();
    await host.dispose();
    assert.ok(closed());
  }
}

// A new materialization owns each proposal. The caller decides whether to consent after inspecting it.
export async function verifyControls(root: string, cwd: string, scenario: 'matched' | 'dropped' | 'fresh' | 'alias') {
  const homePath = join(root, `controls-${scenario}`);
  await mkdir(homePath, { mode: 0o700 });
  const fresh = scenario === 'fresh';
  const configPath = join(homePath, 'config.toml');
  if (fresh) {
    assert.equal(await realpath(cwd), cwd);
    await writeFile(configPath, freshHomeConfig, { flag: 'wx', mode: 0o600 });
  }
  const sessionId = parseAgentSessionId(`codex-controls-${scenario}`);
  const peer = createWorkspacePeer(scenario);
  let consent: ControlApproval<'codex'> | null = null;
  const controller = createCodexControlledProvider({
    version: 1, binaryPath: join(root, 'synthetic-codex'), homePath, env: { HOME: root }, spawn: peer.spawn,
    readAuthority: id => id === instanceId ? 'example-authority' : null,
    readApproval: scope => scope.instanceId === instanceId && scope.workingDirectory === cwd
      && scope.sessionId === sessionId ? consent : null,
  });
  const definition = { providerKey: CODEX_PROVIDER_KEY, instanceId, driverConfiguration: { catalogWorkingDirectory: cwd } };
  const host = await createAgentHost({ drivers: [controller.driver], instances: [definition] });
  async function prepare() {
    const discovery = await controller.discover({ instanceId, workingDirectory: cwd });
    assert.equal(discovery.kind, 'available');
    assert.equal(peer.openings().length, 0);
    const row = discovery.menu.models.find(item => item.model === model);
    assert.ok(row && row.supportedReasoningEfforts.includes(reasoningEffort));
    if (fresh) {
      assert.ok(discovery.menu.sandboxModes.includes('workspace-write'));
      assert.ok(!discovery.menu.inherit.includes('access'));
    } else assert.ok(row.serviceTiers.includes('priority'));
    const alias = discovery.menu.permissionProfileAliases?.find(profile => profile.id === 'review');
    if (scenario === 'alias') assert.deepEqual(alias, { id: 'review', extends: ':read-only' });
    const selection = fresh ? {
      model, reasoningEffort, access: { kind: 'sandbox', mode: 'workspace-write' },
      approvalPolicy: 'on-request', approvalsReviewer: 'user',
    } as const : {
      model, reasoningEffort, access: alias ? { kind: 'profile', ...alias } as const : { kind: 'sandbox', mode: 'read-only' } as const,
      serviceTier: { kind: 'listed', id: 'priority' },
    } as const;
    const result = controller.prepare({
      discovery, sessionId, selection, expiresAtMs: Date.now() + 60_000,
      requireBeforeInput: fresh ? ['model', 'access', 'approvalPolicy', 'approvalsReviewer'] : ['model', 'access', 'serviceTier'],
    });
    assert.equal(result.kind, 'ready');
    const { launch } = result;
    assert.deepEqual(launch.proposal.scope, { instanceId, sessionId, workingDirectory: cwd });
    assert.deepEqual(launch.proposal.selection, selection);
    assert.equal(launch.proposal.runtime.route, 'chatgpt');
    consent = launch.approval;
    return launch;
  }

  let launch: Awaited<ReturnType<typeof prepare>>;
  try {
    launch = await prepare();
    const input = { instanceId, sessionId, cwd, configuration: launch.configuration };
    if (scenario === 'dropped') {
      await assert.rejects(host.openSession(input));
      assert.equal(peer.tasks().length, 0);
    } else {
      const session = await host.openSession(input);
      try {
        const parts = [{ type: 'text', text: 'Write parser tests.' }] as const;
        await session.run({ parts, interactionMode: launch.interactionMode }, { onRequest: async () => null });
        assert.deepEqual(peer.tasks().map(task => [task?.model, task?.effort, task?.input]), [[model, reasoningEffort, parts]]);
      } finally {
        await session.close();
      }
    }
    if (fresh) {
      assert.deepEqual(peer.sessionDirectories, [cwd]);
      assert.equal(peer.openings().length, 1);
      const { serviceName, historyMode, ...opening } = peer.openings()[0]!;
      assert.equal(typeof serviceName, 'string');
      assert.ok(historyMode === undefined || historyMode === 'legacy');
      // The process owns cwd. An opening override could implicitly persist project trust.
      assert.deepEqual(opening, { model, sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user' });
      const { input: task, ...turn } = peer.tasks()[0]!;
      assert.ok(Array.isArray(task));
      assert.deepEqual(turn, {
        cwd, model, effort: reasoningEffort, threadId: launch.receipt().ids.sessionId,
        approvalPolicy: 'on-request', approvalsReviewer: 'user',
      });
    } else if (scenario === 'alias') {
      for (const frame of [...peer.openings(), ...peer.tasks()]) {
        assert.equal(frame?.permissions, 'review');
        assert.equal(frame?.sandbox, undefined);
        assert.equal(frame?.sandboxPolicy, undefined);
      }
    } else {
      assert.deepEqual(peer.openings().map(frame => [frame?.model, frame?.sandbox, frame?.serviceTier]),
        [[model, 'read-only', 'priority']]);
    }
  } finally {
    consent = null;
    await host.dispose();
    assert.ok(peer.closed());
  }
  const receipt = parseCodexControlReceipt(JSON.parse(JSON.stringify(launch.receipt())));
  assert.equal(receipt.proposalRevision, launch.proposal.revision);
  assert.equal(receipt.cleanup, 'confirmed');
  assert.equal(receipt.send, scenario === 'dropped' ? 'refused' : 'settled');
  if (scenario !== 'dropped') {
    assert.equal(receipt.terminal, 'completed');
    for (const field of launch.proposal.requireBeforeInput) {
      assert.equal(receipt.fields.find(entry => entry.field === field)?.outcome, 'matched');
    }
    assert.equal(receipt.fields.find(entry => entry.field === 'reasoningEffort')?.outcome, 'matched');
    if (fresh) {
      assert.equal(receipt.invalidation, undefined);
      assert.equal(receipt.ids.turnId, 'native-turn');
      assert.deepEqual(peer.configWrites(), []);
      assert.equal(await readFile(configPath, 'utf8'), freshHomeConfig);
    }
  } else {
    assert.deepEqual(receipt.refusal, { code: 'incomplete', phase: 'open', action: 'stop', field: 'serviceTier' });
    assert.equal(receipt.ids.turnId, undefined);
  }
  return receipt;
}

export async function verifyCodex(root: string, cwd: string) {
  assert.equal(ordinary.providerKey, CODEX_PROVIDER_KEY);
  await rejectLegacyModule(root);
  // @ts-expect-error A misspelled discovery mode must be rejected by the installed declarations and at runtime.
  assert.throws(() => createCodexProviderDriver({ credentialDiscovery: 'declared' }), TypeError);
  // @ts-expect-error Both synchronous callbacks are mandatory.
  assert.throws(() => createVerifiedCodexProvider({ readAuthority: () => 'revision' }), TypeError);
  const callbacks = { readAuthority: () => 'revision', readApproval: () => null };
  assert.throws(() => createVerifiedCodexProvider({ ...callbacks, credentialDiscovery: 'ambient' }), TypeError);
  assert.throws(() => createVerifiedCodexProvider({ ...callbacks, apiKeyDelivery: 'environment-and-stdio' }), TypeError);
  assert.throws(() => createVerifiedCodexProvider({ ...callbacks, turnSelectionEvidence: false }), TypeError);

  const journal = await collectTerminal(root, cwd);
  await verifyControls(root, cwd, 'matched');
  await verifyControls(root, cwd, 'dropped');
  await verifyControls(root, cwd, 'fresh');
  const permission = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
  const replay = execFileSync(process.execPath, [
    permission, `--allow-fs-read=${process.cwd()}`, '--import', './offline-guard.mjs', fileURLToPath(new URL('./replay.js', import.meta.url)),
  ], { input: JSON.stringify(journal), encoding: 'utf8', env: { HOME: root, PATH: '' }, timeout: 10_000 });
  return JSON.parse(replay);
}
