// ------------------------------------------------------------------------------------------------
//                inboxCleanup.test.ts - A turn OpenCode fails before delivery removes its own prompt (R1)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import {
  createOpenCodeHarness,
  openCodeSelectedConfiguration,
  openCodeTurn,
  OPENCODE_TEST_SESSION,
  runOpenCodeTurn,
} from './support/harness.js';

const FIRST_PROMPT = 'msg_1eeb5cf5e001wsYdmam25UXbW9';
const SECOND_PROMPT = 'msg_1eeb61126001CJTiruya2FiK4x';

test('a turn OpenCode fails before delivery removes its own prompt, so the next turn runs only its own', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: ['execution-failures'] });
  try {
    const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'agent', optionId: 'no-such-agent' }]));
    const failed = (await runOpenCodeTurn(session, openCodeTurn('Say hi', '1'))).at(-1);
    assert.ok(failed?.type === 'turn.completed' && failed.payload.outcome === 'failed');
    assert.equal(failed.payload.error?.code, 'opencode_execution_failed');
    assert.deepEqual(harness.requests().filter((entry) => entry.method === 'DELETE' && entry.path.includes('/inbox/')).map((entry) => entry.path),
      [`/api/session/${OPENCODE_TEST_SESSION}/inbox/${FIRST_PROMPT}`]);

    assert.equal(session.configuration.kind, 'selectable');
    if (session.configuration.kind !== 'selectable') return;
    await session.configuration.applyConfigurationSelection({ selection: {
      key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'build' },
    } });
    await runOpenCodeTurn(session, openCodeTurn('Say hi', '2'));
    assert.deepEqual(harness.requests().filter((entry) => entry.kind === 'delivered').map((entry) => entry.inboxID), [SECOND_PROMPT],
      'the second execution delivered only the second prompt');
  } finally {
    await harness.dispose();
  }
});

test('an attached turn whose events stop before delivery cancels its own inbox entry before releasing the connection', { timeout: 30_000 }, async () => {
  const inboxID = 'msg_dropped_before_delivery';
  const harness = await createOpenCodeAttachHarness({ events: [[
    { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID, sessionID: OPENCODE_TEST_SESSION, item: { type: 'user', payload: { text: 'go' } } } } },
    { dropStream: true },
  ]] });
  try {
    const session = await harness.createSession();
    await assert.rejects(runOpenCodeTurn(session, openCodeTurn('Work')), { name: 'ProviderTurnUncertaintyError' });
    const deleted = harness.requests().filter((entry) => entry.method === 'DELETE' && entry.path === `/api/session/${OPENCODE_TEST_SESSION}/inbox/${inboxID}`);
    assert.equal(deleted.length, 1, 'the surviving server can no longer run that prompt');
  } finally {
    await harness.dispose();
  }
});
