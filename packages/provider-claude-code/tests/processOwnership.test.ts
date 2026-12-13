// ------------------------------------------------------------------------------------------------
//                processOwnership.test.ts - Claude Code's processes end with their opening or session (D47)
// ------------------------------------------------------------------------------------------------
// The real Claude Agent SDK launches a recorded Claude Code peer; the provider must own that process
// group from the start, so an aborted opening and a closed session leave nothing running.

import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';

import { sessionConfiguration, temporaryDirectory } from './support/harness.js';
import { alive, readPeerPid, recordedCliFrames, writeClaudeCodePeer, type ClaudeCodePeerBehavior } from './support/peer.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function open(t: Parameters<typeof temporaryDirectory>[0], behavior: Omit<ClaudeCodePeerBehavior, 'frames'>) {
  const directory = await temporaryDirectory(t);
  const peer = await writeClaudeCodePeer(directory, { frames: await recordedCliFrames('native-turn'), ...behavior });
  const driver = createClaudeCodeProviderDriver({
    pathToClaudeCodeExecutable: peer.path,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), ...peer.environment },
  });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-processes'), driverConfiguration: {} };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  t.after(async () => {
    for (const name of ['pid', 'child', 'grandchild'] as const) {
      const pid = await readPeerPid(directory, name);
      if (alive(pid)) process.kill(pid!, 'SIGKILL');
    }
    await registry.dispose();
  });
  return { instance: registry.requireInstance(definition.instanceId), directory };
}

async function until(condition: () => Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await sleep(25);
  }
  return condition();
}

test('an opening aborted while Claude Code initializes ends its process before rejecting', { timeout: 30_000 }, async (t) => {
  const { instance, directory } = await open(t, { initializeDelayMs: 1_000 });
  const controller = new AbortController();
  const opening = instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-abort-1'), workingDirectory: directory, configuration: sessionConfiguration,
    onBindingCreated: () => undefined, signal: controller.signal,
  });
  assert.ok(await until(async () => (await readPeerPid(directory, 'pid')) !== undefined, 10_000), 'Claude Code started');
  controller.abort();
  await assert.rejects(Promise.resolve(opening), { name: 'AbortError' });
  const pid = await readPeerPid(directory, 'pid');
  assert.equal(alive(pid), false, 'Claude Code is gone when the opening rejects');
  await sleep(1_500);
  assert.equal(alive(pid), false, 'Claude Code stays gone after its initialization would have finished');
});

test('closing a session ends Claude Code and everything it started', { timeout: 30_000 }, async (t) => {
  const { instance, directory } = await open(t, { descendants: true });
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-close-1'), workingDirectory: directory, configuration: sessionConfiguration,
    onBindingCreated: () => undefined,
  });
  assert.ok(await until(async () => (await readPeerPid(directory, 'grandchild')) !== undefined, 10_000), 'descendants started');
  const pids = await Promise.all((['pid', 'child', 'grandchild'] as const).map((name) => readPeerPid(directory, name)));
  assert.deepEqual(pids.map(alive), [true, true, true]);
  await session.close({ reason: 'shutdown' });
  assert.deepEqual(pids.map(alive), [false, false, false], 'Claude Code, its shell and the shell\'s sleep are gone');
});

test('closing a session ends descendants that ignore SIGTERM, found by their process group', { timeout: 30_000 }, async (t) => {
  const { instance, directory } = await open(t, { descendants: 'ignores-term' });
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-close-stubborn'), workingDirectory: directory, configuration: sessionConfiguration,
    onBindingCreated: () => undefined,
  });
  assert.ok(await until(async () => (await readPeerPid(directory, 'grandchild')) !== undefined, 10_000), 'descendants started');
  const pids = await Promise.all((['child', 'grandchild'] as const).map((name) => readPeerPid(directory, name)));
  await session.close({ reason: 'shutdown' });
  assert.deepEqual(pids.map(alive), [false, false], 'a shell and a sleep that ignore SIGTERM are gone once the close resolves');
});
