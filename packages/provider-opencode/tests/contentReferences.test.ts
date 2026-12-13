// ------------------------------------------------------------------------------------------------
//                contentReferences.test.ts - Environment skills and agents referenced in a prompt or a steer (D29)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEnvironmentId, parseAgentTurnId, type AgentContentReferenceInputPart, type AgentTurnInputPart } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { collectOpenCodeTurn, createOpenCodeHarness, type OpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, select } from './support/harness.js';

const ENVIRONMENT = parseAgentEnvironmentId('references-environment');

/** The application's reference to content the session's environment lists, by kind and name. */
async function reference(session: AgentProviderSession, kind: 'skill' | 'agent_definition', name: string): Promise<AgentContentReferenceInputPart> {
  assert.equal(session.environment.kind, 'read');
  if (session.environment.kind !== 'read') throw new Error('unreachable');
  const snapshot = await session.environment.readEnvironment({ environmentId: ENVIRONMENT, signal: AbortSignal.timeout(10_000) });
  assert.equal(snapshot.content.kind, 'available');
  if (snapshot.content.kind !== 'available') throw new Error('unreachable');
  const entry = snapshot.content.catalog.content.find((candidate) => candidate.kind === kind && candidate.name === name);
  assert.ok(entry, `${kind} ${name} is listed`);
  return { type: 'content_reference', environmentId: ENVIRONMENT, environmentRevision: snapshot.revision,
    contentCatalogRevision: snapshot.content.catalog.revision, contentId: entry.contentId, contentRevision: entry.revision };
}

const prompts = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && entry.path === `/api/session/${OPENCODE_TEST_SESSION}/prompt`)
  .map((entry) => entry.body);

async function turn(harness: OpenCodeHarness, session: AgentProviderSession, parts: readonly AgentTurnInputPart[]) {
  const { events } = await collectOpenCodeTurn(session, { turnId: parseAgentTurnId('1'), interactionMode: 'default', summary: 'Referenced', parts },
    (request) => select(request, 'once'));
  const end = events.at(-1);
  return { outcome: end?.type === 'turn.completed' ? end.payload.outcome : undefined,
    error: end?.type === 'turn.completed' ? end.payload.error?.code : undefined, prompts: prompts(harness) };
}

test('a referenced skill and agent reach OpenCode as its prompt\'s own skills and agents, beside the user\'s text', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'] });
  try {
    const session = await harness.createSession();
    const parts = [{ type: 'text' as const, text: 'Explain this repository' }, await reference(session, 'skill', 'OpenCode'),
      await reference(session, 'agent_definition', 'Explore')];
    const { outcome, prompts: sent } = await turn(harness, session, parts);
    assert.equal(outcome, 'completed');
    assert.deepEqual(sent.map((body) => [body?.text, body?.skills, body?.agents]), [['Explain this repository', [{ id: 'opencode' }], [{ name: 'explore' }]]]);
  } finally {
    await harness.dispose();
  }
});

test('a reference alone is a prompt; one the session\'s OpenCode no longer lists fails the turn before anything is sent', async () => {
  const listed = await createOpenCodeHarness({ events: ['native-turn'] });
  try {
    const session = await listed.createSession();
    const { prompts: sent } = await turn(listed, session, [await reference(session, 'skill', 'OpenCode')]);
    assert.deepEqual(sent.map((body) => [body?.text, body?.skills]), [['', [{ id: 'opencode' }]]]);
  } finally {
    await listed.dispose();
  }
  const stale = await createOpenCodeHarness({ events: ['native-turn'] });
  try {
    const session = await stale.createSession();
    const gone = { ...await reference(session, 'skill', 'OpenCode'), contentId: (await reference(session, 'agent_definition', 'Explore')).contentId
      .replace(/^./u, (first) => (first === 'a' ? 'b' : 'a')) } as AgentContentReferenceInputPart;
    const { outcome, error, prompts: sent } = await turn(stale, session, [{ type: 'text', text: 'Go' }, gone]);
    assert.deepEqual([outcome, error, sent], ['failed', 'opencode_content_reference_unknown', []]);
  } finally {
    await stale.dispose();
  }
});

test('a steer carries a referenced skill in OpenCode\'s steer delivery; an unlisted one is refused without a write', async () => {
  // OpenCode takes the steer it receives into the running turn.
  const harness = await createOpenCodeHarness({ steered: true, events: [openCodeSyntheticTurn([
    { gate: 'steer', event: { type: 'session.inbox.enqueued', data: { sessionID: OPENCODE_TEST_SESSION, inboxID: 'msg_peer_steer', item: { type: 'user' } } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID: OPENCODE_TEST_SESSION, inboxID: 'msg_peer_steer' } } },
  ])] });
  try {
    const session = await harness.createSession();
    const skill = await reference(session, 'skill', 'OpenCode');
    const execution = session.startTurn(openCodeTurn('Work'));
    const results: unknown[] = [];
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      if (!results.length && output.event.type === 'turn.started' && session.steering.kind === 'supported') {
        results.push(await session.steering.steerTurn({ turnId: execution.turnId, parts: [{ ...skill, contentId: `${skill.contentId.slice(0, -1)}0` as never }] }));
        results.push(await session.steering.steerTurn({ turnId: execution.turnId, parts: [{ type: 'text', text: 'Also this' }, skill] }));
      }
      if (output.event.type === 'request.opened') await execution.resolveRequest({ resolution: select(output.event.payload.request, 'once') });
    }
    assert.deepEqual(results.map((result) => (result as { status: string; error?: { code: string } }).error?.code ?? (result as { status: string }).status),
      ['opencode_content_reference_unknown', 'delivered']);
    assert.deepEqual(prompts(harness).slice(1).map((body) => [body?.delivery, body?.text, body?.skills]), [['steer', 'Also this', [{ id: 'opencode' }]]]);
  } finally {
    await harness.dispose();
  }
});
