// ------------------------------------------------------------------------------------------------
//                nativeTurn.test.ts - A recorded OpenCode 2.2.5 turn through the public driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { readOpenCodeRecording } from '../src/testing/index.js';
import {
  createOpenCodeHarness,
  ofType,
  openCodeTurn,
  OPENCODE_TEST_SESSION,
  runOpenCodeTurn,
  select,
} from './support/harness.js';

test('OpenCode runs as shipped: its own launch, tools and permission replies reach members unchanged', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'] });
  try {
    const session = await harness.createSession();
    const decisions = ['always', 'once', 'reject'];
    const events = await runOpenCodeTurn(session, openCodeTurn('Inspect the workspace and update notes'), (request) => select(request, decisions.shift()!));

    const [launch] = harness.requests().filter((entry) => entry.kind === 'launch');
    assert.deepEqual(launch?.args, ['serve', '--hostname', '127.0.0.1', '--port', '0']);
    assert.equal(launch?.cwd, harness.workspace);
    assert.equal(launch?.credential, true, 'OpenCode received the provider key in OPENAI_API_KEY');
    assert.ok(launch?.env.includes('OPENCODE_PASSWORD'));
    assert.ok(launch?.env.includes('APPLICATION_ONLY_VALUE'), 'the instance environment reaches OpenCode unchanged');

    const posts = harness.requests().filter((entry) => entry.kind === 'request' && entry.method !== 'GET');
    assert.deepEqual(posts.map((entry) => entry.path), [
      '/api/session',
      `/api/session/${OPENCODE_TEST_SESSION}/prompt`,
      `/api/session/${OPENCODE_TEST_SESSION}/permission/per_1eeafafb5001RpFGOq5Fy4LfIG/reply`,
      `/api/session/${OPENCODE_TEST_SESSION}/permission/per_1eeb0027f0016NXzAZDDsJH8ZP/reply`,
      `/api/session/${OPENCODE_TEST_SESSION}/permission/per_1eeb04dcc001Pu4nsv6uT3Ken1/reply`,
    ]);
    assert.deepEqual(posts.slice(2).map((entry) => entry.body), [{ decision: 'always' }, { decision: 'once' }, { decision: 'reject' }]);
    assert.deepEqual(posts[0]?.body.location, { directory: harness.workspace });

    const approvals = ofType(events, 'request.opened').map((event) => event.payload.request);
    assert.deepEqual(approvals.map((request) => request.requestKind === 'approval' && request.subject.kind), ['command', 'file_change', 'file_change']);
    for (const request of approvals) {
      assert.equal(request.requestKind, 'approval');
      if (request.requestKind !== 'approval') continue;
      assert.deepEqual(request.options.map((option) => [option.optionId, option.label, option.decision, option.consequence.kind]), [
        ['once', 'Allow once', 'approved', 'scoped'],
        ['always', 'Always allow', 'approved', 'provider_managed_remembrance'],
        ['reject', 'Reject', 'denied', 'scoped'],
      ]);
    }

    const completed = ofType(events, 'item.completed').map((event) => event.payload);
    const kinds = completed.map((item) => [item.itemKind, item.status]);
    assert.deepEqual(kinds.filter(([kind]) => kind !== 'assistant_message'), [
      ['dynamic_tool_call', 'completed'],
      ['dynamic_tool_call', 'completed'],
      ['dynamic_tool_call', 'completed'],
      ['command_execution', 'completed'],
      ['file_change', 'completed'],
      ['file_change', 'failed'],
    ]);
    const diffOf = (itemId: string) => ofType(events, 'content.delta')
      .filter((event) => event.payload.itemId === itemId && event.payload.streamKind === 'file_change_output').map((event) => event.payload.delta).join('');
    const changes = completed.flatMap((item) => item.itemKind === 'file_change' ? [[item.status, item.details?.changes, diffOf(item.itemId)]] : []);
    // Both approvals carry OpenCode's proposed diff, even when the application rejects the write.
    const proposed = readOpenCodeRecording('native-turn').filter(({ event }) => event.type === 'permission.asked' && event.data.action === 'edit')
      .map(({ event }) => (event.data.metadata as { files: [{ patch: string }] }).files[0].patch.replaceAll('/srv/agenai/workspace', harness.workspace));
    assert.deepEqual(changes, [
      ['completed', [{ path: 'src/math.ts', changeKind: 'modified' }], proposed[0]],
      ['failed', [{ path: 'notes.md', changeKind: 'created' }], proposed[1]],
    ]);
    const command = completed.find((item) => item.itemKind === 'command_execution');
    // OpenCode's shell names the directory it ran the command in (`shell.created`): the workspace itself.
    assert.deepEqual(command?.itemKind === 'command_execution' && command.details, { commandSummary: 'ls -la src', workingPath: '.', exitCode: 0, durationMs: 6 });
    const shellContent = readOpenCodeRecording('native-turn').find(({ event }) => event.type === 'session.tool.success'
      && event.data.id === 'call_T5ZZcikJTRHClmR4RJYOcdn9')?.event.data.content as [{ text: string }];
    assert.equal(shellContent[0].text.length, 214);
    assert.deepEqual(ofType(events, 'content.delta').filter(({ payload }) => payload.streamKind === 'command_output' && payload.itemId === command?.itemId)
      .map(({ payload }) => payload.delta), [shellContent[0].text]);
    assert.ok(completed.some((item) => item.itemKind === 'assistant_message'));
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.dispose();
  }
});
