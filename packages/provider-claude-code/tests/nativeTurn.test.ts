// ------------------------------------------------------------------------------------------------
//                nativeTurn.test.ts - Recorded native turn through the real driver and runtime
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { approve, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';

test('a recorded default-mode turn maps Claude tools, prompts and usage through the validating runtime', { timeout: 20_000 }, async (t) => {
  const { instance, directory, sdk } = await openTestInstance(t, ['native-turn']);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Do the recorded steps.', (request) => {
    if (request.requestKind !== 'approval') return undefined;
    const ids: string[] = request.options.map((option) => option.optionId);
    return approve(ids.includes('allow-remember') && request.subject.title === 'Write' ? 'allow-remember' : 'allow-once')(request);
  });
  const kinds = turn.events.filter((event) => event.type === 'item.completed').map((event) => (event.payload as { itemKind: string }).itemKind);
  assert.ok(kinds.includes('command_execution'));
  assert.ok(kinds.includes('file_change'));
  assert.ok(kinds.includes('assistant_message'));
  assert.equal(turn.requests.length, 3);
  assert.deepEqual(turn.requests[1]!.requestKind === 'approval' && turn.requests[1]!.options.map((option) => option.optionId),
    ['allow-once', 'allow-remember', 'deny']);
  assert.deepEqual(turn.receipts, [{ status: 'delivered' }, { status: 'delivered' }, { status: 'delivered' }]);
  const write = sdk.received.permissionReplies[1] as { updatedPermissions?: unknown[] };
  assert.deepEqual(write.updatedPermissions, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]);
  const completed = turn.events.at(-1)!;
  assert.equal(completed.type, 'turn.completed');
  assert.equal((completed.payload as { outcome: string }).outcome, 'completed');
  assert.equal(turn.events.filter((event) => event.type === 'usage.observed').length, 2);
  await session.close({ reason: 'shutdown' });
});
