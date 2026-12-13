// ------------------------------------------------------------------------------------------------
//                grokBuildSubagents.test.ts - Grok's own subagent tree as canonical collaboration
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId, type AgentCollaborationNode } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import type { GrokBuildJson, GrokBuildPeerTurn } from '@agen-ai/provider-grok-build/testing';

const MAIN = GROK_BUILD_TEST_THREAD_ID;
const EXPLORER = '01a1ec1c-1556-7601-a9ee-d46706500415';
const READER = '01a1ec1c-1556-7601-a9ee-d46706500416';

function subagent(sessionId: string, update: Record<string, GrokBuildJson>) {
  return { sessionId, update };
}

function spawned(parent: string, child: string, description: string) {
  return subagent(parent, {
    sessionUpdate: 'subagent_spawned', subagent_id: child, parent_session_id: parent, child_session_id: child,
    subagent_type: 'general-purpose', description, model: 'grok-4.7',
  });
}

function finished(parent: string, child: string, status: string) {
  return subagent(parent, { sessionUpdate: 'subagent_finished', subagent_id: child, child_session_id: child, status, turns: 2, tool_calls: 3, output: 'done' });
}

async function nodesOf(execution: AgentProviderTurnExecution): Promise<{ nodes: AgentCollaborationNode[]; terminal: string | undefined }> {
  const nodes: AgentCollaborationNode[] = [];
  let terminal: string | undefined;
  for await (const output of execution.outputs as AsyncIterable<AgentProviderOutput>) {
    if (output.kind !== 'event') continue;
    if (output.event.type === 'collaboration.updated') nodes.push(output.event.payload.node);
    terminal = output.event.type;
  }
  return { nodes, terminal };
}

test('nested Grok subagents form one tree, even when a grandchild is reported before its parent', async () => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn: GrokBuildPeerTurn) {
        turn.notify('_x.ai/session_notification', spawned(EXPLORER, READER, 'Read the config'));
        turn.notify('_x.ai/session_notification', spawned(MAIN, EXPLORER, 'Explore the repository'));
        turn.notify('_x.ai/session_notification', subagent(MAIN, {
          sessionUpdate: 'subagent_progress', subagent_id: EXPLORER, child_session_id: EXPLORER, turn_count: 1, tool_call_count: 1,
        }));
        turn.notify('_x.ai/session_notification', finished(EXPLORER, READER, 'failed'));
        turn.notify('_x.ai/session_notification', finished(MAIN, EXPLORER, 'completed'));
        return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
      },
    },
  });
  try {
    const { nodes, terminal } = await nodesOf(await harness.startTurn(grokBuildTurnCommand()));
    assert.equal(terminal, 'turn.completed');
    const latest = new Map(nodes.map((node) => [node.title, node]));
    const explorer = latest.get('Explore the repository');
    const reader = latest.get('Read the config');
    assert.ok(explorer && reader);
    assert.equal(explorer.parentCollaborationId, undefined);
    assert.equal(reader.parentCollaborationId, explorer.collaborationId);
    assert.equal(reader.rootCollaborationId, explorer.collaborationId);
    assert.deepEqual([explorer.status, explorer.progress, explorer.outcome], ['completed', '2 turns, 3 tool calls', { kind: 'completed' }]);
    assert.equal(reader.status, 'failed');
    assert.equal(reader.outcome?.kind, 'failed');
    assert.deepEqual(nodes.map((node) => [node.title, node.status]), [
      ['Explore the repository', 'running'],
      ['Read the config', 'running'],
      ['Explore the repository', 'running'],
      ['Read the config', 'failed'],
      ['Explore the repository', 'completed'],
    ]);
  } finally {
    await harness.cleanup();
  }
});

test('a subagent that finishes after its turn ended is reported in the member\'s next turn', async () => {
  let prompts = 0;
  const firstPrompt = Promise.withResolvers<GrokBuildPeerTurn>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn: GrokBuildPeerTurn) {
        prompts += 1;
        if (prompts === 1) {
          turn.notify('_x.ai/session_notification', spawned(MAIN, EXPLORER, 'Background research'));
          firstPrompt.resolve(turn);
        }
        return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
      },
    },
  });
  try {
    const first = await nodesOf(await harness.startTurn(grokBuildTurnCommand()));
    assert.deepEqual(first.nodes.map((node) => node.status), ['running']);
    (await firstPrompt.promise).notify('_x.ai/session_notification', finished(MAIN, EXPLORER, 'cancelled'));
    const second = await nodesOf(await harness.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId('5') }));
    assert.deepEqual(second.nodes.map((node) => [node.collaborationId, node.status]), [[first.nodes[0]!.collaborationId, 'canceled']]);
  } finally {
    await harness.cleanup();
  }
});

test('Grok waking the same child publishes a new attempt with its own terminal result', async (t) => {
  const { readGrokBuildFixture } = await import('@agen-ai/provider-grok-build/testing');
  const { turn } = readGrokBuildFixture<{ turn: Array<{ notify?: { method: string; params: { update?: Record<string, GrokBuildJson> } } }> }>(
    'v1.0.77/subagent-permission.json',
  );
  const updates = turn.flatMap<Record<string, GrokBuildJson>>(({ notify }) => {
    const update = notify?.params.update;
    return update && String(update.sessionUpdate).startsWith('subagent_')
      ? [{ ...update, parent_session_id: MAIN }] : [];
  });
  assert.equal(updates.length, 3);
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { async onPrompt(peer) {
    for (const update of updates) peer.notify('_x.ai/session_notification', subagent(MAIN, update));
    const secondAttempt = 'at1.4f59dde43a7940419ad950007806b143';
    for (const update of updates) peer.notify('_x.ai/session_notification', subagent(MAIN, {
      ...update, attempt_id: secondAttempt,
      ...(update.sessionUpdate === 'subagent_finished' ? { status: 'failed' } : {}),
    }));
    return { stopReason: 'end_turn' };
  } } });
  t.after(harness.cleanup);
  const { nodes, terminal } = await nodesOf(await harness.startTurn(grokBuildTurnCommand()));
  assert.equal(terminal, 'turn.completed');
  assert.deepEqual(nodes.map(({ status }) => status), ['running', 'running', 'completed', 'running', 'running', 'failed']);
  assert.equal(new Set(nodes.slice(0, 3).map(({ collaborationId }) => collaborationId)).size, 1);
  assert.equal(new Set(nodes.slice(3).map(({ collaborationId }) => collaborationId)).size, 1);
  assert.notEqual(nodes[0]?.collaborationId, nodes[3]?.collaborationId);
});

// Orderings from xAI's subagent_attempt_lifecycle.rs. Letters identify attempts, not child sessions.
for (const { name, schedule, expected } of [
  { name: 'first finish before its spawn', schedule: ['finish A', 'spawn A'], expected: ['completed'] },
  { name: 'finish before replayed wake', schedule: ['spawn A', 'finish A', 'fail B', 'spawn B'], expected: ['completed', 'failed'] },
  { name: 'prior finish after an overlapping wake', schedule: ['spawn A', 'spawn B', 'finish A', 'fail B'], expected: ['completed', 'failed'] },
  { name: 'legacy finish before two typed spawns', schedule: ['legacy finish', 'spawn A', 'spawn B'], expected: ['completed', 'running'] },
]) {
  test(`Grok settles each attempt in vendor order: ${name}`, async (t) => {
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { async onPrompt(peer) {
      for (const step of schedule) {
        const [action, attempt] = step.split(' ');
        const { update } = (action === 'spawn' ? spawned(MAIN, EXPLORER, 'Explore the repository')
          : finished(MAIN, EXPLORER, action === 'fail' ? 'failed' : 'completed'));
        peer.notify('_x.ai/session_notification', subagent(MAIN, {
          ...update,
          ...(action === 'legacy' ? {} : { attempt_id: `at1.${attempt}` }),
          ...(action === 'fail' ? { turns: 3, tool_calls: 7 } : {}),
        }));
      }
      return { stopReason: 'end_turn' };
    } } });
    t.after(harness.cleanup);
    const { nodes, terminal } = await nodesOf(await harness.startTurn(grokBuildTurnCommand()));
    const attempts = new Map(nodes.map((node) => [node.collaborationId, node]));
    assert.equal(terminal, 'turn.completed');
    assert.deepEqual([...attempts.values()].map(({ status }) => status), expected);
    if (schedule.includes('fail B')) assert.equal([...attempts.values()][1]?.progress, '3 turns, 7 tool calls');
  });
}

for (const location of ['session', 'attempt'] as const) {
  test(`a private subagent ${location} identity cannot be correlated across instances`, async (t) => {
    const credential = 'fixture-private-subagent-key';
    const privateSession = location === 'session' ? `child-${credential}` : EXPLORER;
    const attempt = location === 'attempt' ? `attempt-${credential}` : 'at1.first';
    const publicId = async () => {
      const harness = createGrokBuildAdapterHarness('scripted', [], [], {
        provider: { credentials: { apiKey: credential } },
        script: { async onPrompt(peer) {
          for (const { update } of [spawned(MAIN, privateSession, 'Explore'), finished(MAIN, privateSession, 'completed')]) {
            peer.notify('_x.ai/session_notification', subagent(MAIN, { ...update, attempt_id: attempt }));
          }
          return { stopReason: 'end_turn' };
        } },
      });
      t.after(harness.cleanup);
      const { nodes } = await nodesOf(await harness.startTurn(grokBuildTurnCommand()));
      assert.deepEqual(nodes.map(({ status }) => status), ['running', 'completed']);
      assert.equal(nodes[0]?.collaborationId, nodes[1]?.collaborationId);
      assert.ok(!JSON.stringify(nodes).includes(credential));
      return nodes[0]?.collaborationId;
    };
    assert.notEqual(await publicId(), await publicId());
  });
}
