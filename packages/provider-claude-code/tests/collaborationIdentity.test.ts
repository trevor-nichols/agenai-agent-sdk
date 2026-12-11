// ------------------------------------------------------------------------------------------------
//                collaborationIdentity.test.ts - A subagent's published identity survives a mid-turn login (D56)
// ------------------------------------------------------------------------------------------------
// The runtime forbids changing a collaboration node's title or objective once published. The provider's
// credential set is fixed when the instance materializes: Claude's own login keeps its token in Claude's
// store, so a sign-in mid-turn teaches the guard nothing, and every later update of a node carries the
// identity it was first published with. The reader is held at a small output capacity, so the updates
// after the login are read from Claude only once it has completed.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { parseAgentInstanceId, parseAgentTurnId, type AgentCollaborationNode, type AgentEvent } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';
import { createScriptedClaudeSdk, loadClaudeCodeFixture, writeScriptedClaude } from '@agen-ai/provider-claude-code/testing';

import { NODE_PATH } from './support/authenticationFixture.js';
import { approve, openTestSession, temporaryDirectory } from './support/harness.js';

test('a login mid-turn leaves every published subagent title and objective as first published, and the turn completes', { timeout: 60_000 }, async (t) => {
  const root = await temporaryDirectory(t);
  const home = join(root, 'home');
  const claude = await writeScriptedClaude(join(root, 'bin'), { home: join(home, '.claude') });
  const driver = createClaudeCodeProviderDriver({
    sdk: async () => createScriptedClaudeSdk([loadClaudeCodeFixture('subagents')]) as never, pathToClaudeCodeExecutable: claude.path,
    env: { PATH: NODE_PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') }, limits: { outputCapacity: 2 },
  });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-identity'), driverConfiguration: {} };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  t.after(() => registry.dispose());
  const instance = registry.requireInstance(definition.instanceId);
  const { session } = await openTestSession(instance as never, root);
  const execution = session.startTurn({ turnId: parseAgentTurnId('turn-1'), interactionMode: 'default', parts: [{ type: 'text', text: 'Review with subagents.' }] } as never);
  const reader = execution.outputs[Symbol.asyncIterator]();
  const events: AgentEvent[] = [];
  const read = async (until: (event: AgentEvent) => boolean) => {
    for (let next = await reader.next(); !next.done; next = await reader.next()) {
      if (next.value.kind !== 'event') continue;
      const event = next.value.event;
      events.push(event);
      if (event.type === 'request.opened') await execution.resolveRequest({ resolution: approve('allow-once')(event.payload.request)! });
      if (until(event)) return;
    }
  };
  await read((event) => event.type === 'collaboration.updated');
  // Claude's own sign-in, run as the user's terminal would, while the turn waits on the reader.
  const authentication = instance.adapter.authentication;
  assert.equal(authentication.kind, 'supported');
  if (authentication.kind !== 'supported') return;
  const login = authentication.start({ attemptId: 'mid-turn', flow: 'terminal' })[Symbol.asyncIterator]();
  const prompt = (await login.next()).value as { progress: { interaction?: { kind: string; command: string; args: readonly string[] } } };
  assert.equal(prompt.progress.interaction?.kind, 'command');
  await promisify(execFile)(prompt.progress.interaction!.command, [...prompt.progress.interaction!.args], { env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: NODE_PATH } });
  let status: string | undefined;
  for (let next = await login.next(); !next.done && status !== 'completed'; next = await login.next()) {
    status = (next.value as { progress?: { status?: string } }).progress?.status;
  }
  assert.equal(status, 'completed');
  await read(() => false);
  const nodes = events.filter((event) => event.type === 'collaboration.updated').map((event) => (event.payload as { node: AgentCollaborationNode }).node);
  const identities = new Map<string, string>();
  for (const node of nodes) {
    const identity = JSON.stringify([node.title, node.objective]);
    assert.equal(identities.get(node.collaborationId) ?? identity, identity, `${node.collaborationId} kept its published identity`);
    identities.set(node.collaborationId, identity);
  }
  assert.ok(nodes.length > identities.size, 'nodes were updated after they were first published');
  assert.equal((events.at(-1)?.payload as { outcome?: string } | undefined)?.outcome, 'completed');
  await session.close({ reason: 'shutdown' });
});
