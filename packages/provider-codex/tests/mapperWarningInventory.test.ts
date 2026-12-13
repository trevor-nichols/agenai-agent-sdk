// ------------------------------------------------------------------------------------------------
//                mapperWarningInventory.test.ts - Codex's warnings and degraded-state notices are runtime warnings and leave the turn's outcome Codex's - Dependencies: displayTurn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import type { CodexRecordedTurn } from '../src/testing/index.js';
import { publishDisplayTurn } from './support/displayTurn.js';

const THREAD = 'thread-display';
const TURN = 'turn-display';
const notice = (method: string, params: CodexJsonObject) => ({ method, params }) as CodexAppServerInboundMessage;
const mcpStatus = (status: string, extra: CodexJsonObject = {}) =>
  notice('mcpServer/startupStatus/updated', { name: 'docs', status, threadId: null, ...extra });
const threadStatus = (type: string) => notice('thread/status/changed', { threadId: THREAD, status: { type, ...type === 'active' ? { activeFlags: [] } : {} } });

/** Shapes from codex-cli 0.167.2's generated schema; each warning before the quiet states of the same notifications. */
const NOTICES_TURN: CodexRecordedTurn = {
  threadId: THREAD,
  turnId: TURN,
  beforeApproval: [
    { method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'inProgress' } } },
    notice('warning', { threadId: null, message: 'Codex could not refresh the model catalog.' }),
    notice('model/rerouted', { threadId: THREAD, turnId: TURN, fromModel: 'gpt-5.6', toModel: 'gpt-5.6-mini', reason: 'highRiskCyberActivity' }),
    notice('autoApprovalReview/strictReviewRequired', { threadId: THREAD, turnId: TURN, startedAtMs: 1_789_000_000_000 }),
    mcpStatus('failed', { error: 'The docs server needs a new sign-in.', failureReason: 'reauthenticationRequired' }),
    mcpStatus('failed'),
    mcpStatus('cancelled'),
    notice('mcpServer/oauthLogin/completed', { name: 'docs', success: false, threadId: null, loginId: null, error: 'The sign-in was canceled.' }),
    threadStatus('systemError'),
    notice('thread/environment/disconnected', { threadId: THREAD, environmentId: 'remote-1' }),
    mcpStatus('starting'),
    mcpStatus('ready'),
    notice('mcpServer/oauthLogin/completed', { name: 'docs', success: true, threadId: null, loginId: null }),
    threadStatus('active'),
    threadStatus('idle'),
    notice('thread/environment/connected', { threadId: THREAD, environmentId: 'remote-1' }),
  ],
  afterApproval: [{ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'completed' } } }],
};

test("each Codex warning and degraded-state notice is a runtime warning, its quiet states publish nothing, and the turn keeps Codex's outcome", async () => {
  const { events } = await publishDisplayTurn(NOTICES_TURN, undefined);
  const warnings = events.flatMap((event) => event.type === 'runtime.warning'
    ? [[event.payload.code, event.payload.message, event.payload.context?.status]] : []);

  assert.deepEqual(warnings, [
    ['codex_warning', 'Codex could not refresh the model catalog.', undefined],
    ['codex_model_rerouted', 'model rerouted: gpt-5.6 -> gpt-5.6-mini', 'highRiskCyberActivity'],
    ['codex_strict_review_required', 'This request requires additional safety checks, some tool calls might take extra time', undefined],
    ['codex_mcp_server_startup_failed', 'The docs server needs a new sign-in.', 'reauthenticationRequired'],
    ['codex_mcp_server_startup_failed', 'MCP client for `docs` failed to start', undefined],
    ['codex_mcp_server_startup_cancelled', 'MCP startup interrupted. The following servers were not initialized: docs', undefined],
    ['codex_mcp_server_login_failed', 'The sign-in was canceled.', undefined],
    ['codex_thread_system_error', 'Codex reported a system error on this thread.', undefined],
    ['codex_environment_disconnected', 'Codex lost its connection to an environment.', undefined],
  ]);
  const completed = events.at(-1);
  assert.ok(completed?.type === 'turn.completed');
  assert.equal(completed.payload.outcome, 'completed');
});

test('warning classifications stay exact when a display policy changes their prose', async () => {
  const seen: string[] = [];
  const { events } = await publishDisplayTurn(NOTICES_TURN, (value) => { seen.push(value); return 'Edited display.'; });
  const categorized = events.flatMap((event) => event.type === 'runtime.warning' && event.payload.context?.status
    ? [[event.payload.code, event.payload.context.status]] : []);
  assert.deepEqual(categorized, [
    ['codex_model_rerouted', 'highRiskCyberActivity'],
    ['codex_mcp_server_startup_failed', 'reauthenticationRequired'],
  ]);
  assert.ok(seen.includes('The docs server needs a new sign-in.'));
  assert.ok(!seen.includes('highRiskCyberActivity') && !seen.includes('reauthenticationRequired'));
});
