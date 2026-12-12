// ------------------------------------------------------------------------------------------------
//                subagents.test.ts - OpenCode subagents as collaboration nodes and in usage
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentCollaborationNode, AgentEvent } from '@agen-ai/agent-protocol';

import {
  createOpenCodeHarness,
  ofType,
  openCodeResumableSession,
  openCodeTurn,
  runOpenCodeTurn,
  select,
} from './support/harness.js';

function finalNodes(events: readonly AgentEvent[]): ReadonlyMap<string, AgentCollaborationNode> {
  const nodes = new Map<string, AgentCollaborationNode>();
  for (const event of ofType(events, 'collaboration.updated')) nodes.set(event.payload.node.collaborationId, event.payload.node);
  return nodes;
}

test('OpenCode subagents, and a subagent\'s own subagent, appear as collaboration nodes with OpenCode\'s outcomes', async () => {
  const harness = await createOpenCodeHarness({ events: ['nested-subagents-interrupt'] });
  try {
    const session = await harness.createSession();
    const execution = session.startTurn(openCodeTurn('Delegate'));
    const events: AgentEvent[] = [];
    const decisions = ['always', 'once'];
    let interrupted: Promise<unknown> | undefined;
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      events.push(output.event);
      if (output.event.type !== 'request.opened') continue;
      if (decisions.length > 0) await execution.resolveRequest({ resolution: select(output.event.payload.request, decisions.shift()!) });
      else if (session.interruption.kind === 'supported') {
        interrupted = Promise.resolve(session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested' }));
      }
    }
    await interrupted;

    const nodes = [...finalNodes(events).values()];
    const byTitle = new Map(nodes.map((node) => [node.title, node]));
    assert.deepEqual([...byTitle.keys()].sort(), ['Check Git status', 'Find subtract definition', 'Locate subtract definition']);
    const general = byTitle.get('Check Git status')!;
    const nester = byTitle.get('Find subtract definition')!;
    const explore = byTitle.get('Locate subtract definition')!;
    assert.deepEqual([general.status, general.outcome?.kind, general.parentCollaborationId], ['canceled', 'canceled', undefined]);
    assert.deepEqual([nester.status, nester.outcome?.kind, nester.parentCollaborationId], ['completed', 'completed', undefined]);
    assert.deepEqual([explore.status, explore.parentCollaborationId, explore.rootCollaborationId],
      ['completed', nester.collaborationId, nester.collaborationId]);
    assert.deepEqual(nodes.map((node) => node.progress), ['1 tool call', '1 tool call', '1 tool call']);

    assert.equal(session.collaboration.kind, 'supported');
    if (session.collaboration.kind !== 'supported') return;
    assert.deepEqual(await session.collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: explore.collaborationId } }), explore);
  } finally {
    await harness.dispose();
  }
});

test('usage counts OpenCode\'s own session totals since the server started, subagent sessions included', async () => {
  // The recorded session already held the native-turn usage when this turn began.
  const harness = await createOpenCodeHarness({ events: ['todos-mcp-question-subagent'], sessions: openCodeResumableSession(),
    tokens: { input: 11779, output: 425, reasoning: 0, cache: { read: 11891, write: 3362 } } });
  try {
    const session = await harness.resumeSession();
    const events = await runOpenCodeTurn(session, openCodeTurn('Plan, ask and delegate'), (request) => {
      if (request.requestKind === 'approval') return select(request, 'once');
      return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' };
    });
    const usage = ofType(events, 'usage.observed').at(-1)?.payload;
    assert.ok(usage?.measurement.kind === 'snapshot');
    const counters = usage.measurement.counters;
    // Root: 34289/1015/48909/7986 less the 11779/425/11891/3362 it began with; subagent: 636/83/1911/2019.
    const input = (34289 - 11779) + 636;
    const cacheRead = (48909 - 11891) + 1911;
    const cacheWrite = (7986 - 3362) + 2019;
    assert.deepEqual([counters.inputTokens, counters.cacheReadInputTokens, counters.cacheCreationInputTokens, counters.outputTokens]
      .map((counter) => counter.kind === 'at_least' ? counter.value : counter.kind), [input + cacheRead + cacheWrite, cacheRead, cacheWrite, (1015 - 425) + 83]);
    assert.deepEqual(usage.view, { viewId: 'opencode-session-tree-bound', authority: 'authoritative', accounting: 'snapshot',
      population: { descendants: 'included', auxiliary: 'unknown' }, countBasis: { modelCalls: 'observed', turns: 'unsupported' } });
    assert.equal(counters.modelCalls.kind === 'at_least' && counters.modelCalls.value, 12);
  } finally {
    await harness.dispose();
  }
});
