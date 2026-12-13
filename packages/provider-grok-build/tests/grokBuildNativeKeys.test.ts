// ------------------------------------------------------------------------------------------------
//                grokBuildNativeKeys.test.ts - Keys built from native strings keep distinct natives apart
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { parseAgentEnvironmentId, type AgentEvent, type AgentRequest } from '@agen-ai/agent-protocol';

import { createGrokBuildAdapterHarness, grokBuildSessionContext, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { ALLOWED, eventsOf, localIdOf, observe, OPTIONS, sessionId, sessionUpdate, toolCall } from './support/grokBuildIdentityTurns.js';
import { done, select } from './support/grokBuildRequestTestSupport.js';

// ------------------------------------------------------------------------------------------------
//                Grok's resolution of one session's prompt leaves another session's prompt alone
// ------------------------------------------------------------------------------------------------

/** Permission A asks for ("child", "other\0call"); Grok resolves B, ("child\0other", "call") or the control. */
const A = { session: 'child', toolCallId: 'other\u0000call' };
const MARK = 'Grok has sent every resolution.';

for (const open of [false, true]) {
  for (const [label, other] of [['containing NUL', 'child\u0000other'], ['child-other (the control)', 'child-other']] as const) {
    test(`Grok resolving a prompt of session ${label} ${open ? 'while A is open' : 'before A asks'} leaves A to the member`,
      { timeout: 8_000 }, async (t) => {
        const opened = Promise.withResolvers<void>();
        let nativeAnswer: unknown;
        const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { async onPrompt(turn) {
          const interaction = (session: string, toolCallId: string, update: 'pending_interaction' | 'interaction_resolved') =>
            turn.notify('_x.ai/session_notification', sessionUpdate(session, {
              sessionUpdate: update, tool_call_id: toolCallId, ...(update === 'pending_interaction' ? { kind: 'permission' } : {}),
            }));
          const resolveB = () => {
            interaction(other, 'call', 'pending_interaction');
            interaction(other, 'call', 'interaction_resolved');
          };
          interaction(A.session, A.toolCallId, 'pending_interaction');
          if (!open) resolveB();
          const request = turn.request('session/request_permission', { sessionId, options: OPTIONS,
            toolCall: { ...toolCall(A.toolCallId, 0), _meta: { 'x.ai/requestingSessionId': A.session } } }, { acknowledge: false });
          if (open) {
            await opened.promise;
            resolveB();
          }
          turn.notify('session/update', sessionUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: MARK } }));
          nativeAnswer = (await request).result;
          return done(turn);
        } } });
        t.after(harness.cleanup);
        const execution = (await harness.createSession()).startTurn(grokBuildTurnCommand());
        const events: AgentEvent[] = [];
        const receipts: string[] = [];
        let request: AgentRequest | undefined;
        for await (const output of execution.outputs) {
          if (output.kind !== 'event') continue;
          events.push(output.event);
          if (output.event.type === 'request.opened') {
            request = output.event.payload.request;
            opened.resolve();
          }
          // Grok's notifications arrive in order, so B's resolution has been observed once the mark is.
          if (output.event.type === 'content.delta' && output.event.payload.delta === MARK && request) {
            receipts.push((await execution.resolveRequest({ resolution: select(request, 'allow-once') })).status);
          }
        }
        assert.deepEqual(events.flatMap(({ type }) => type === 'request.opened' || type === 'request.unavailable' ? [type] : []),
          ['request.opened']);
        assert.deepEqual(receipts, ['delivered']);
        assert.deepEqual(nativeAnswer, ALLOWED);
      });
  }
}

// ------------------------------------------------------------------------------------------------
//                Subagent attempts and skills
// ------------------------------------------------------------------------------------------------

test('a subagent session id that reads as a session and attempt tuple gets a collaboration node of its own', async (t) => {
  const spawns: readonly Readonly<Record<string, string>>[] = [{ child_session_id: 'child', attempt_id: 'at1' }, { child_session_id: '["child","at1"]' }];
  const observed = await observe(t, async (turn) => {
    for (const spawn of spawns) {
      turn.notify('_x.ai/session_notification', sessionUpdate(sessionId, {
        sessionUpdate: 'subagent_spawned', parent_session_id: sessionId, description: `Spawn ${spawn.child_session_id}`, ...spawn,
      }));
    }
  });
  const nodes = eventsOf(observed.outputs).flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node] : []);
  assert.deepEqual(nodes.map(({ collaborationId, title }) => [collaborationId, title]), [
    [localIdOf('collaboration', '["child","at1"]'), 'Spawn child'],
    [localIdOf('collaboration', '["[\\"child\\",\\"at1\\"]"]'), 'Spawn ["child","at1"]'],
  ]);
});

test('two skills that differ only in where NUL falls are distinct, so the catalog is not refused as ambiguous', async (t) => {
  let directory = '';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { onRequest(message) {
    if (message.method !== '_x.ai/skills/list') return undefined;
    const skill = (name: string, path: string) => ({ name, description: `Skill ${name}`, path: join(directory, path), scope: 'local', enabled: true });
    return { result: { skills: [skill('review', '.grok/skills/review/SKILL.md'),
      skill('y\u0000z', '.grok/skills/x'), skill('z', '.grok/skills/x\u0000y')] } };
  } } });
  t.after(harness.cleanup);
  directory = harness.workspaceRoot;
  const { environment } = await harness.instance;
  assert.ok(environment.kind === 'read');
  const snapshot = await environment.readEnvironment({ environmentId: parseAgentEnvironmentId('fixture-environment'),
    configuration: grokBuildSessionContext().configuration, workingDirectory: directory, signal: new AbortController().signal });
  assert.ok(snapshot.content.kind === 'available', JSON.stringify(snapshot.content));
  assert.ok(snapshot.content.catalog.content.some(({ name }) => name === 'review'));
});
