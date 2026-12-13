// ------------------------------------------------------------------------------------------------
//                grokBuildLocalIdentity.test.ts - A lone surrogate never shares a local id with U+FFFD
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  approvedTools, assertCompletedWithoutCancel, assertCorrelated, digest, eventsOf, itemIdOf, KEY, lifecycleOf, localIdOf,
  observe, sessionId, sessionUpdate,
} from './support/grokBuildIdentityTurns.js';

/** UTF-8 encodes the lone surrogate of each first id as U+FFFD, the second id's character. */
const PAIR = (stem: string) => [`${stem}\ud800`, `${stem}\ufffd`] as const;

test('tool calls whose ids differ only by a lone surrogate and U+FFFD are two items with their own progress', async (t) => {
  const ids = PAIR('call').map((id) => `${id}\n`);
  const observed = await observe(t, approvedTools(ids));
  for (const id of ids) assertCorrelated(observed, itemIdOf(id), digest('tool', id));
  const progress = (id: string) => [...new Set(eventsOf(observed.outputs).flatMap((event) => event.type === 'progress.updated'
    && event.providerRefs?.itemId === digest('tool', id) ? [event.payload.progressId] : []))];
  assert.deepEqual(ids.map(progress), ids.map((id) => [localIdOf('tool-progress', id)]));
  assert.equal(new Set([...ids.map((id) => itemIdOf(id)), ...ids.map((id) => localIdOf('tool-progress', id))]).size, 4);
  assertCompletedWithoutCancel(observed, 2);
});

test('messages whose ids differ only by a lone surrogate and U+FFFD are two items', async (t) => {
  const ids = PAIR('message');
  const observed = await observe(t, async (turn) => {
    for (const messageId of ids) {
      turn.notify('session/update', sessionUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: 'Done.' } }));
    }
  });
  const events = eventsOf(observed.outputs);
  for (const id of ids) {
    assert.deepEqual(lifecycleOf(events, itemIdOf(id, 'text')), [`item.started:in_progress:${id}`, `item.completed:completed:${id}`]);
  }
  assert.notEqual(itemIdOf(ids[0], 'text'), itemIdOf(ids[1], 'text'));
  assertCompletedWithoutCancel(observed, 0);
});

test('credential-bearing tool call ids that differ only by a lone surrogate and U+FFFD get distinct private aliases', async (t) => {
  const observed = await observe(t, approvedTools(PAIR(`command-${KEY}`)), { credentials: { apiKey: KEY } });
  const started = eventsOf(observed.outputs).flatMap((event) => event.type === 'item.started'
    ? [[event.payload.itemId, event.providerRefs?.itemId ?? '']] : []);
  assert.equal(started.length, 2);
  for (const [, reference] of started) assert.match(reference, /^grok-private-tool-[0-9a-f]{24}$/u);
  assert.equal(new Set(started.map(([itemId]) => itemId)).size, 2);
  assert.equal(new Set(started.map(([, reference]) => reference)).size, 2);
  assert.ok(!JSON.stringify(observed.outputs).includes(KEY));
  assertCompletedWithoutCancel(observed, 2);
});

test('subagent sessions whose ids differ only by a lone surrogate and U+FFFD are two collaboration nodes', async (t) => {
  const children = PAIR('child');
  const observed = await observe(t, async (turn) => {
    for (const child of children) {
      turn.notify('_x.ai/session_notification', sessionUpdate(sessionId, {
        sessionUpdate: 'subagent_spawned', parent_session_id: sessionId, child_session_id: child, description: 'Spawn',
      }));
    }
  });
  const nodes = eventsOf(observed.outputs).flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node.collaborationId] : []);
  assert.deepEqual(nodes, children.map((child) => localIdOf('collaboration', child)));
  assert.notEqual(nodes[0], nodes[1]);
});
