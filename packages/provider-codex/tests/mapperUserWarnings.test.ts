// ------------------------------------------------------------------------------------------------
//                mapperUserWarnings.test.ts - Codex's guardian, deprecation and provider sign-in warnings reach the application as Codex wrote them - Dependencies: displayTurn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import type { CodexRecordedTurn } from '../src/testing/index.js';
import { publishDisplayTurn } from './support/displayTurn.js';

const THREAD = 'thread-display';
const TURN = 'turn-display';
const recovery = (phase: 'Started' | 'Completed', message: string) =>
  ({ method: `modelProvider/authRecovery${phase}`, params: { threadId: THREAD, turnId: TURN, provider: 'openai', message } }) as CodexAppServerInboundMessage;

/** Shapes from codex-cli 0.167.2's generated schema (`GuardianWarningNotification`, `DeprecationNoticeNotification`, `AuthRecoveryNotification`). */
const WARNINGS_TURN: CodexRecordedTurn = {
  threadId: THREAD,
  turnId: TURN,
  beforeApproval: [
    { method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'inProgress' } } },
    { method: 'guardianWarning', params: { threadId: THREAD, message: '  The guardian blocked `rm -rf build` twice.\n' } },
    { method: 'deprecationNotice', params: { summary: '`approval_policy = "on-failure"` is deprecated', details: 'Use `on-request`.' } },
    { method: 'deprecationNotice', params: { summary: 'A notice without details', details: null } },
    recovery('Started', 'Refreshing the OpenAI sign-in…'),
    recovery('Completed', 'Signed in to OpenAI again.'),
    { method: 'guardianWarning', params: { threadId: THREAD } },
  ],
  afterApproval: [{ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'completed' } } }],
};

test("Codex's guardian warnings, deprecation notices and provider sign-in recoveries are runtime warnings with Codex's own text", async () => {
  const publication = publishDisplayTurn(WARNINGS_TURN, undefined);
  await assert.doesNotReject(publication, 'each warning is a valid protocol message, so the turn completes');
  const warnings = (await publication).events.flatMap((event) =>
    event.type === 'runtime.warning' ? [[event.payload.code, event.payload.message, event.payload.context?.operation]] : []);
  assert.deepEqual(warnings, [
    ['codex_guardian_warning', 'The guardian blocked `rm -rf build` twice.', 'guardianWarning'],
    ['codex_deprecation_notice', '`approval_policy = "on-failure"` is deprecated', 'deprecationNotice'],
    ['codex_deprecation_notice', 'Use `on-request`.', 'deprecationNotice'],
    ['codex_deprecation_notice', 'A notice without details', 'deprecationNotice'],
    ['codex_auth_recovery_started', 'Refreshing the OpenAI sign-in…', 'modelProvider/authRecoveryStarted'],
    ['codex_auth_recovery_completed', 'Signed in to OpenAI again.', 'modelProvider/authRecoveryCompleted'],
    ['codex_guardian_warning', 'Codex reported a guardian warning.', 'guardianWarning'],
  ]);
});
