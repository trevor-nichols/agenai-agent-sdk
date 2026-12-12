// ------------------------------------------------------------------------------------------------
//                requestsDialogs.test.ts - request_user_dialog kinds the provider declares and routes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentRequest, AgentRequestResolution } from '@agen-ai/agent-protocol';

import { openDriverInstance, openTestSession, runTestTurn } from './support/harness.js';
import { until } from './support/realPeer.js';
import { mutate, withFixture } from './support/requestsFixtures.js';

const NOTICE = {
  title: 'Synthetic notice title about a change to auto mode.',
  paragraphs: ['Synthetic first paragraph of the notice.', 'Synthetic second paragraph: auto mode keeps working for now.'],
  helpUrl: 'https://example.com/help/auto-mode',
};

const asDialog = (dialogKind: string, payload: Record<string, unknown>) => mutate('user-dialog', ({ events }) => {
  events.find((event) => event.kind === 'user_dialog')!.request = { dialogKind, payload };
});

const canceled = (request: AgentRequest): AgentRequestResolution => ({ requestKind: request.requestKind, requestId: request.requestId, disposition: 'canceled' }) as never;

test('a refusal fallback dialog is declared, published with Claude\'s choices, and answered with Claude\'s result', { timeout: 20_000 }, async (t) => {
  const { sdk, session } = await withFixture(t, 'user-dialog');
  const turn = await runTestTurn(session as never, 'Continue.', (request) => request.requestKind === 'elicitation' ? {
    requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
    answers: [{ fieldId: request.fields[0]!.fieldId, kind: 'single_select', value: 'retry_fallback' }],
  } as never : undefined);
  const options = sdk.received.options[0]!;
  assert.equal(options.onUserDialog, '[function]');
  assert.deepEqual(options.supportedDialogKinds, ['refusal_fallback_prompt', 'auto_mode_server_fallback']);
  const request = turn.requests[0]!;
  assert.equal(request.requestKind === 'elicitation' && request.prompt,
    'Session paused\nThis model\'s safeguards flagged this message. This sometimes happens with safe, normal conversations.');
  assert.deepEqual(request.requestKind === 'elicitation' && request.fields.map((field) => [field.kind, field.required, (field as { options?: unknown }).options]), [
    ['single_select', true, [
      { value: 'retry_fallback', label: 'Switch to the fallback model', description: 'claude-opus-4-8' },
      { value: 'edit_prompt', label: 'Edit prompt and retry', description: 'claude-fable-5' },
    ]],
  ]);
  assert.deepEqual(sdk.received.dialogReplies, [{ behavior: 'completed', result: 'retry_fallback' }]);
  assert.equal((turn.events.at(-1)!.payload as { outcome: string }).outcome, 'completed');
  await session.close({ reason: 'shutdown' });
});

test('dismissing the refusal dialog is Claude\'s own Escape: cancelled', { timeout: 20_000 }, async (t) => {
  const { sdk, session } = await withFixture(t, 'user-dialog');
  await runTestTurn(session as never, 'Continue.', canceled);
  assert.deepEqual(sdk.received.dialogReplies, [{ behavior: 'cancelled' }]);
  await session.close({ reason: 'shutdown' });
});

test('the auto-mode notice continues on confirmation and, like Claude\'s notice, interrupts when dismissed', { timeout: 30_000 }, async (t) => {
  for (const [answer, result] of [['confirm', 'continue'], ['dismiss', 'interrupt']] as const) {
    const { sdk, session } = await withFixture(t, asDialog('auto_mode_server_fallback', NOTICE));
    const turn = await runTestTurn(session as never, 'Continue.', (request) => request.requestKind !== 'elicitation' ? undefined
      : answer === 'dismiss' ? canceled(request) : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
        answers: [{ fieldId: request.fields[0]!.fieldId, kind: 'confirmation', confirmed: true }] } as never);
    const request = turn.requests[0]!;
    assert.equal(request.requestKind === 'elicitation' && request.prompt, [NOTICE.title, ...NOTICE.paragraphs, NOTICE.helpUrl].join('\n\n'));
    assert.deepEqual(sdk.received.dialogReplies, [{ behavior: 'completed', result }]);
    await session.close({ reason: 'shutdown' });
  }
});

test('a dialog kind the provider did not declare is never answered', { timeout: 20_000 }, async (t) => {
  const { sdk, session } = await withFixture(t, asDialog('enum_prompt', { title: 'Pick one' }));
  const turn = await runTestTurn(session as never, 'Continue.', canceled);
  assert.equal(turn.requests.length, 0);
  assert.deepEqual(sdk.received.dialogReplies, [null]);
  await session.close({ reason: 'shutdown' });
});

test('a dialog that ends without the user is left for Claude to settle, never answered with a cancel', { timeout: 40_000 }, async (t) => {
  const { sdk, session } = await withFixture(t, 'user-dialog');
  const closing: unknown[] = [];
  await runTestTurn(session as never, 'Continue.', () => {
    closing.push(session.close({ reason: 'shutdown' }));
    return undefined;
  }).catch((error: unknown) => assert.equal((error as Error).name, 'AbortError'));
  await Promise.all(closing);
  assert.equal(closing.length, 1);
  // The fake takes the interrupt but, unlike Claude Code, never withdraws its dialog, so close's own hand-back leaves the dialog to
  // Claude as its deadline ends; close returns by that deadline, and the hand-back's reply follows it.
  await until(() => sdk.received.dialogReplies.length > 0, 2_000);
  assert.deepEqual(sdk.received.dialogReplies, [null]);
});

test('a turn Claude takes the interrupt for but never ends still leaves close time to hand Claude Code back: close completes by its deadline', { timeout: 20_000 }, async (t) => {
  const graceMs = 400;
  // The driver's own session: the registry's wrapper drops close's outcome (owed to MS012).
  const { sdk, instance, directory } = await openDriverInstance(t, ['user-dialog'], { limits: { interruptGraceMs: graceMs } });
  const { session } = await openTestSession(instance as never, directory);
  let closed: Promise<unknown> | undefined;
  let began = 0;
  await runTestTurn(session as never, 'Continue.', () => {
    began = performance.now();
    closed = Promise.resolve(session.close({ reason: 'shutdown' }));
    return undefined;
  }).catch((error: unknown) => assert.equal((error as Error).name, 'AbortError'));
  assert.deepEqual(await closed, { cleanup: 'completed' });
  assert.ok(performance.now() - began <= graceMs + 50, 'close returned by its deadline');
  assert.deepEqual([sdk.received.controls.filter((control) => control.action === 'interrupt').length, sdk.received.dialogReplies], [1, [null]]);
});
