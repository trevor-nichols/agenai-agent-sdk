// ------------------------------------------------------------------------------------------------
//                requestsProposal.test.ts - A file tool's proposed change reaches the application before its prompt
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent, AgentRequest } from '@agen-ai/agent-protocol';

import { approve, runTestTurn } from './support/harness.js';
import { mutate, withFixture } from './support/requestsFixtures.js';

const CREATED = '--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1,1 @@\n+alpha\n\\ No newline at end of file\n';
/** The recorded tool result text, published after the change on the same stream (it names the run's workspace). */
const WRITTEN = /^Synthetic tool wrote the file \S+\/notes\.txt /u;
const UPDATED = /^The file \S+\/notes\.txt was changed by a fixture tool\. /u;

/** The stream's deltas: the change Claude made or proposed, then its result text. */
function changes(deltas: readonly AgentEvent[], result: RegExp): readonly string[] {
  const texts = deltas.map((event) => payload(event).delta as string);
  assert.match(texts.at(-1)!, result);
  return texts.slice(0, -1);
}

type Payload = Record<string, any>;
const payload = (event: AgentEvent) => event.payload as Payload;
const fileDeltas = (events: readonly AgentEvent[], itemId: string) => events.filter((event) => event.type === 'content.delta'
  && payload(event).itemId === itemId && payload(event).streamKind === 'file_change_output');
const itemOf = (events: readonly AgentEvent[], title: string) =>
  payload(events.find((event) => event.type === 'item.started' && payload(event).title === title)!).itemId as string;

async function nativeTurn(t: Parameters<typeof withFixture>[0], change: (events: Record<string, any>[]) => void = () => undefined) {
  // A key the guard holds may cut a stream at other points; these deltas are read as the route holding none publishes them.
  const { session } = await withFixture(t, mutate('native-turn', ({ events }) => change(events)), { credentials: 'harness-login' });
  const turn = await runTestTurn(session as never, 'Run it.', approve('allow-once'));
  await session.close({ reason: 'shutdown' });
  return turn;
}

test('a Write\'s proposed file is on its subject item before the prompt opens, and an unchanged result does not repeat it', { timeout: 20_000 }, async (t) => {
  const turn = await nativeTurn(t);
  const write = turn.requests.find((request) => request.requestKind === 'approval' && request.subject.title === 'Write') as
    Extract<AgentRequest, { requestKind: 'approval' }>;
  const itemId = 'itemId' in write.subject ? write.subject.itemId : '';
  const opened = turn.events.findIndex((event) => event.type === 'request.opened' && payload(event).request.requestId === write.requestId);
  const deltas = fileDeltas(turn.events, itemId);
  assert.deepEqual(changes(deltas, WRITTEN), [CREATED]);
  assert.ok(turn.events.indexOf(deltas[0]!) < opened, 'the proposed change precedes the request');
});

test('an Edit\'s proposed old and new text comes first; Claude\'s positioned diff adds what the input could not show', { timeout: 20_000 }, async (t) => {
  const turn = await nativeTurn(t);
  assert.deepEqual(changes(fileDeltas(turn.events, itemOf(turn.events, 'Edit')), UPDATED), [
    '--- a/notes.txt\n+++ b/notes.txt\n@@ Claude\'s proposed edit @@\n-alpha\n+beta\n',
    '--- a/notes.txt\n+++ b/notes.txt\n@@ -1,1 +1,1 @@\n-alpha\n\\ No newline at end of file\n+beta\n\\ No newline at end of file\n',
  ]);
});

test('a result Claude reports as modified by the user publishes Claude\'s diff even when it matches the proposal', { timeout: 20_000 }, async (t) => {
  const turn = await nativeTurn(t, (events) => {
    events.find((event) => event.message?.tool_use_result?.type === 'create')!.message.tool_use_result.userModified = true;
  });
  assert.deepEqual(changes(fileDeltas(turn.events, itemOf(turn.events, 'Write')), WRITTEN), [CREATED, CREATED]);
});
