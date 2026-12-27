// ------------------------------------------------------------------------------------------------
//                verification.ts - Verified admission, refusal and offline replay from installed public entrypoints
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId, parseAgentSessionId, type AgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentProviderEventOutput } from '@agen-ai/agent-runtime';
import { CODEX_PROVIDER_KEY } from '@agen-ai/provider-codex';
import { createCodexProviderDriver, createVerifiedCodexProvider, type CodexApproval } from '@agen-ai/provider-codex/node';

import { createWorkspacePeer } from './peer.js';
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

async function collectTerminal(root: string, cwd: string): Promise<JournalRecord> {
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
  const permission = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
  const replay = execFileSync(process.execPath, [
    permission, `--allow-fs-read=${process.cwd()}`, '--import', './offline-guard.mjs', fileURLToPath(new URL('./replay.js', import.meta.url)),
  ], { input: JSON.stringify(journal), encoding: 'utf8', env: { HOME: root, PATH: '' }, timeout: 10_000 });
  return JSON.parse(replay);
}
