// ------------------------------------------------------------------------------------------------
//                grokBuildFork.live.test.ts - Installed Grok through-turn fork in an isolated home
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';

import { apiKey as key, binaryPath, skipLiveRoute } from './settings.js';

test('Grok Build live API-key fork truncates the native child history and keeps the parent', {
  skip: skipLiveRoute('api-key'),
  timeout: 180_000,
}, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ms008-grok-fork-')));
  const cwd = join(root, 'workspace');
  const homePath = join(root, 'home');
  await mkdir(cwd);
  await mkdir(homePath);
  t.after(() => rm(root, { recursive: true, force: true }));
  const driver = createGrokBuildProviderDriver({
    binaryPath, credentials: { apiKey: key! }, homePath,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: homedir(), TMPDIR: tmpdir() }, catalogWorkingDirectory: cwd,
  });
  const instanceId = parseAgentInstanceId('grok-live-native-fork');
  const firstMarker = 'MS008_FORK_KEEP_FIRST';
  const secondMarker = 'MS008_FORK_DROP_SECOND';
  const thirdMarker = 'MS008_FORK_CHILD_CONTINUES';
  let parentId: string | undefined;
  let childId: string | undefined;
  try {
    const host = await createAgentHost({ drivers: [driver], instances: [{ providerKey: driver.providerKey, instanceId, driverConfiguration: {} }] });
    try {
      const parent = await host.openSession({ instanceId, cwd });
      const prompt = (marker: string) => `Reply only with the exact text ${marker}. Do not use tools or edit files.`;
      const first = await parent.run(prompt(firstMarker), {
        onEvent(event) { parentId ??= event.providerRefs?.conversationId; },
      });
      const second = await parent.run(prompt(secondMarker));
      assert.ok(first.outcome === 'completed' && second.outcome === 'completed', 'source turns did not complete');
      assert.ok(parent.branch && parentId, 'Grok did not expose a source binding and branch operation');
      const child = await parent.branch({ throughTurnId: first.turnId });
      const third = await child.run(prompt(thirdMarker), {
        onEvent(event) { childId ??= event.providerRefs?.conversationId; },
      });
      assert.ok(third.outcome === 'completed' && childId && childId !== parentId, 'child did not complete under a distinct native session');
      await child.close();
      await parent.close();
      const sessions = join(homePath, 'sessions');
      const files = await readdir(sessions, { recursive: true });
      const history = async (nativeId: string) => {
        const relative = files.find((file) => file.endsWith('/updates.jsonl') && dirname(file).endsWith(`/${nativeId}`));
        assert.ok(relative, 'native updates file missing for the test session');
        return readFile(join(sessions, relative), 'utf8');
      };
      const [parentHistory, forkedHistory] = await Promise.all([history(parentId), history(childId)]);
      assert.ok(parentHistory.includes(firstMarker) && parentHistory.includes(secondMarker), 'source did not retain both turns');
      assert.ok(forkedHistory.includes(firstMarker) && !forkedHistory.includes(secondMarker) && forkedHistory.includes(thirdMarker),
        'native child did not preserve the requested prompt boundary');
      t.diagnostic('native parent retained both prompts, child kept only the first prompt and completed its own turn');
    } finally {
      await host.dispose();
    }
  } catch (error) {
    const code = error && typeof error === 'object' && 'reasonCode' in error && typeof error.reasonCode === 'string'
      && /^grok_build_[a-z_]+$/u.test(error.reasonCode) ? error.reasonCode : undefined;
    const safe = error instanceof assert.AssertionError && typeof error.message === 'string'
      && !error.message.includes(key ?? '\0') ? error.message : undefined;
    throw new Error(code ?? safe ?? 'Native fork smoke failed.');
  }
});

test('installed Grok forks a long-path workspace into a different native workspace', {
  skip: skipLiveRoute('api-key'),
  timeout: 90_000,
}, async (t) => {
  const { createAgentProviderRegistry } = await import('@agen-ai/agent-runtime');
  const { parseAgentConfigurationRevisionId, parseAgentSessionId, parseAgentTurnId } = await import('@agen-ai/agent-protocol');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ms008-grok-long-fork-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 's'.repeat(200), 'w'.repeat(200), 'x'.repeat(100));
  const destination = join(root, 'destination');
  const homePath = join(root, 'home');
  await Promise.all([mkdir(source, { recursive: true }), mkdir(destination), mkdir(homePath)]);
  const driver = createGrokBuildProviderDriver({
    binaryPath, credentials: { apiKey: key! }, homePath,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: homedir(), TMPDIR: tmpdir() }, catalogWorkingDirectory: root,
  });
  const instanceId = parseAgentInstanceId('grok-live-long-fork');
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [{
    providerKey: driver.providerKey, instanceId, driverConfiguration: {},
  }] });
  try {
    const { adapter } = registry.requireInstance(instanceId);
    const sessionId = parseAgentSessionId('live-long-fork-parent');
    const turnId = parseAgentTurnId('live-long-fork-turn');
    const configuration = { kind: 'selected' as const, revision: parseAgentConfigurationRevisionId('live-long-fork-empty'),
      catalogRevision: 1, selections: [] };
    const parent = await adapter.createSession({
      configuration, sessionId, workingDirectory: source, onBindingCreated() {},
    });
    const outputs = await Array.fromAsync(parent.startTurn({ turnId, interactionMode: 'default',
      parts: [{ type: 'text', text: 'Reply only with FORK_LONG_WORKSPACE. Do not use tools.' }],
    }).outputs);
    const terminal = outputs.find((output) => output.kind === 'event' && output.event.type === 'turn.completed');
    const historyAnchor = terminal?.kind === 'event' && terminal.event.providerRefs?.historyAnchor;
    assert.ok(historyAnchor && historyAnchor.length < source.length, 'Grok did not confirm the long-path history anchor.');
    assert.equal(adapter.branching.kind, 'through_turn');
    const child = await adapter.branching.branchSession({
      configuration, sessionId: parseAgentSessionId('live-long-fork-child'), workingDirectory: destination,
      source: { sessionId, binding: parent.binding, throughTurn: { turnId, historyAnchor } }, onBindingCreated() {},
    });
    assert.notEqual(child.binding.conversationId, parent.binding.conversationId);
    await child.close({ reason: 'idle' });
    await parent.close({ reason: 'idle' });
    t.diagnostic('Grok loaded the native child from a source path longer than the SDK anchor limit.');
  } catch (error) {
    const code = error && typeof error === 'object' && 'reasonCode' in error && typeof error.reasonCode === 'string'
      && /^grok_build_[a-z_]+$/u.test(error.reasonCode) ? error.reasonCode : undefined;
    const safe = error instanceof assert.AssertionError && !error.message.includes(key ?? '\0') ? error.message : undefined;
    throw new Error(code ?? safe ?? 'Live long-path fork failed.');
  } finally {
    await registry.dispose();
  }
});
