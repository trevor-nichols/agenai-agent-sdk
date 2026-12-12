// ------------------------------------------------------------------------------------------------
//                noticeWarnings.test.ts - OpenCode's warnings and degraded-state notices as runtime.warning, the outcome kept (checklist 4)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { openCodeRecordingPath, type OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_KEY, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const CHILD = 'ses_notice_child_0001';
const EXHAUSTED = 'Free usage limit reached. Connect a provider to keep going.';

const warnings = (events: readonly AgentEvent[]) => ofType(events, 'runtime.warning')
  .map((event) => [event.payload.code, event.payload.message, event.providerRefs?.conversationId]);
const outcome = (events: readonly AgentEvent[]) => {
  const end = events.at(-1);
  return end?.type === 'turn.completed' ? [end.payload.outcome, end.payload.reason] : undefined;
};
const native = (type: string, data: Readonly<Record<string, unknown>>): OpenCodeRecordedEvent => ({ event: { type, data } });
const step = (type: string, data: Readonly<Record<string, unknown>>, session = sessionID) =>
  native(type, { sessionID: session, assistantMessageID: 'msg_notice_step', ...data });
const action = { reason: 'free-limit', provider: 'opencode', title: 'Free limit reached', message: EXHAUSTED, label: 'Connect',
  link: 'https://opencode.example/connect' };

const NOTICES: readonly OpenCodeRecordedEvent[] = [
  step('session.step.started', { agent: 'build', model: { providerID: 'opencode', id: 'big-pickle' }, started: 1 }),
  step('session.step.failed', { error: { type: 'provider.transport', message: `Upstream closed the stream for ${OPENCODE_TEST_KEY}`, status: 502,
    response: { body: 'upstream body' } } }),
  step('session.retry.scheduled', { attempt: 1, at: 1, error: { type: 'provider.transport', message: 'Upstream closed the stream' } }),
  step('session.step.ended', { finish: 'length', cost: 0, tokens: { input: 1, output: 1 } }),
  step('session.step.ended', { finish: 'stop', cost: 0, tokens: { input: 1, output: 1 } }),
  step('session.step.failed', { error: { type: 'aborted', message: 'Step interrupted' } }),
  step('session.step.failed', { error: { type: 'provider.content-filter', message: 'Provider blocked the response' }, finish: 'content-filter' }),
  native('session.compaction.started', { sessionID, reason: 'auto' }),
  native('session.compaction.failed', { sessionID, reason: 'auto', error: { type: 'compaction.failed', message: 'The summary request was rejected' } }),
  native('session.status', { sessionID, status: { type: 'retry', attempt: 1, message: 'Rate limited', next: 1 } }),
  native('session.status', { sessionID, status: { type: 'retry', attempt: 2, message: 'Rate limited', next: 1, action } }),
  native('session.status', { sessionID, status: { type: 'retry', attempt: 3, message: 'Rate limited', next: 1, action } }),
  native('session.status', { sessionID, status: { type: 'busy' } }),
  native('tui.toast.show', { title: 'Formatter', message: 'prettier is not installed', variant: 'warning', duration: 5_000 }),
  native('tui.toast.show', { message: 'Saved', variant: 'success', duration: 5_000 }),
  native('location.shutdown', {}),
];

/** Capitalizes the first lowercase letter: each application changes the text again, and its length never changes. */
const capitalizeOnce = (value: string) => value.replace(/\p{Ll}/u, (letter) => letter.toUpperCase());
for (const [run, policy] of [['no display policy', undefined], ['a non-idempotent display policy', capitalizeOnce]] as const) {
  test(`with ${run}, every OpenCode notice in a turn is a runtime.warning carrying OpenCode's text once, and a recovered step failure still completes`,
    async () => {
      const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(NOTICES)] }, policy ? { options: { displayPolicy: policy } } : {});
      const shown = policy ?? ((value: string) => value);
      try {
        const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
        assert.deepEqual(ofType(events, 'runtime.retrying').map(({ payload }) => payload), [{
          owner: 'provider', attempt: 1, delayMs: 0,
          error: { category: 'unknown', code: 'opencode_model_call_retrying', message: shown('OpenCode is retrying the model call.'),
            recovery: { kind: 'none' }, context: { component: 'provider-opencode', operation: 'opencode.turn' } },
        }]);
        assert.deepEqual(warnings(events), [
          ['opencode_step_failed', `OpenCode's model call failed: ${shown('Upstream closed the stream for [REDACTED]')}`],
          ['opencode_step_output_limit', shown('OpenCode\'s model response reached its output token limit.')],
          ['opencode_step_content_filtered', `OpenCode's model provider filtered the response: ${shown('Provider blocked the response')}`],
          ['opencode_compaction_failed', `OpenCode could not compact the conversation: ${shown('The summary request was rejected')}`],
          ['opencode_retry_action', `${shown('Free limit reached')}: ${shown(EXHAUSTED)} (${shown(action.link)})`],
          ['opencode_toast_warning', `${shown('Formatter')}: ${shown('prettier is not installed')}`],
          ['opencode_location_shutdown', shown('OpenCode shut down this workspace\'s services; approvals, questions and tool calls waiting on them were closed.')],
        ].map((entry) => [...entry, sessionID]));
        assert.deepEqual(outcome(events), ['completed', undefined]);
      } finally {
        await harness.dispose();
      }
    });
}

test('a subagent\'s notice carries the subagent\'s own session, and OpenCode\'s own outcome ends the turn after a notice', async () => {
  type Case = readonly [string, readonly OpenCodeRecordedEvent[], OpenCodeRecordedEvent, readonly unknown[], readonly unknown[], (readonly OpenCodeRecordedEvent[])?];
  const cases: readonly Case[] = [
    ['a failed step of the execution running before OpenCode delivered this turn\'s prompt', [], native('session.execution.succeeded', { sessionID }),
      [], ['completed', undefined], [step('session.step.failed', { error: { type: 'provider.rate-limit', message: 'Slow down' } })]],
    ['a subagent\'s failed step', [native('session.created', { sessionID: CHILD, parentID: sessionID, title: 'Explore' }),
      native('session.execution.started', { sessionID: CHILD }),
      step('session.step.failed', { error: { type: 'provider.rate-limit', message: 'Slow down' } }, CHILD),
      native('session.execution.succeeded', { sessionID: CHILD })],
    native('session.execution.succeeded', { sessionID }),
    [['opencode_step_failed', 'OpenCode\'s model call failed: Slow down', CHILD]], ['completed', undefined]],
    ['a failed step that fails the execution', [step('session.step.failed', { error: { type: 'provider.free-limit', message: EXHAUSTED } })],
      native('session.execution.failed', { sessionID, error: { type: 'provider.free-limit', message: EXHAUSTED } }),
      [['opencode_step_failed', `OpenCode's model call failed: ${EXHAUSTED}`, sessionID]], ['failed', 'provider.free-limit']],
    ['OpenCode shutting down during the execution', [], native('session.execution.interrupted', { sessionID, reason: 'shutdown' }),
      [['opencode_execution_interrupted', 'OpenCode shut down during this execution and resumes it when it starts again.', sessionID]], ['canceled', undefined]],
    ['an interrupt someone asked for', [], native('session.execution.interrupted', { sessionID, reason: 'user' }), [], ['canceled', undefined]],
  ];
  for (const [label, body, terminal, expected, end, beforeDelivery = []] of cases) {
    const [enqueued, started, delivered, ...rest] = openCodeSyntheticTurn(body).slice(0, -1);
    const harness = await createOpenCodeHarness({ events: [[enqueued!, started!, ...beforeDelivery, delivered!, ...rest, terminal]] });
    try {
      const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
      assert.deepEqual(warnings(events), expected, label);
      assert.deepEqual(outcome(events), end, label);
    } finally {
      await harness.dispose();
    }
  }
});

test('a compaction OpenCode could not finish reports OpenCode\'s reason as a warning before the operation fails', async () => {
  const inboxID = 'msg_notice_compaction';
  const error = { type: 'compaction.failed', message: 'The summary did not fit the model\'s window' };
  const harness = await createOpenCodeHarness({ events: [[
    { gate: 'compact', event: { type: 'session.inbox.enqueued', data: { inboxID, sessionID, item: { type: 'compaction' } } } },
    native('session.execution.started', { sessionID }), native('session.inbox.delivered', { sessionID, inboxID }),
    native('session.compaction.started', { sessionID, reason: 'manual', inputID: inboxID }),
    native('session.compaction.failed', { sessionID, reason: 'manual', inputID: inboxID, error }),
    native('session.execution.failed', { sessionID, error }),
  ]] });
  try {
    const session = await harness.createSession();
    if (session.operations.kind !== 'supported') return assert.fail('compaction is supported');
    const outputs: AgentProviderOutput[] = [];
    const settled = await Promise.resolve(session.operations.invokeOperation({ observationTurnId: parseAgentTurnId('compact-observation'),
      invocation: { invocationId: parseAgentOperationInvocationId('compact-1'), operationId: parseAgentOperationId('compact-session'), expectedRevision: 1, values: [] },
      onOutput: (output) => { outputs.push(output); } })).then((result) => result.status, (error: unknown) => `rejected ${String(error)}`);
    assert.equal(settled, 'failed');
    assert.deepEqual(warnings(outputs.flatMap((output) => (output.kind === 'event' ? [output.event] : []))),
      [['opencode_compaction_failed', `OpenCode could not compact the conversation: ${error.message}`, sessionID]]);
  } finally {
    await harness.dispose();
  }
});

/** OpenCode's recorded catalogs with MCP servers in the states its status route reports, `broken` failing with `error`. */
function mcpCatalogs(error: string): Readonly<Record<string, unknown>> {
  const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
  return { ...catalogs, mcp: { ...catalogs.mcp, data: [
    { name: 'spike', status: { status: 'connected' } },
    { name: 'broken', status: { status: 'failed', error } },
    { name: 'linear', status: { status: 'needs_auth', error: 'Authorization required' } },
  ] } };
}

const MCP_TURN = [
  native('mcp.status.changed', { server: 'broken' }),
  ...openCodeSyntheticTurn([native('mcp.status.changed', { server: 'broken' }), native('mcp.status.changed', { server: 'spike' }),
    native('mcp.status.changed', { server: 'linear' }), native('tui.toast.show', { message: 'Plugin crashed', variant: 'error', duration: 5_000 })]),
];
const mcpWarnings = (error: string) => [
  ['opencode_mcp_server_failed', `OpenCode's MCP server broken failed: ${error}`, sessionID],
  ['opencode_mcp_server_needs_auth', 'OpenCode\'s MCP server linear needs authentication: Authorization required', sessionID],
];

test('an MCP server OpenCode reports failed or waiting for authorization is a warning once per state, even when it failed before the turn', async () => {
  const harness = await createOpenCodeHarness({ events: [MCP_TURN], catalogs: mcpCatalogs(`NotFound: ChildProcess.spawn (/opt/mcp ${OPENCODE_TEST_KEY})`) });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    assert.deepEqual(warnings(events), [...mcpWarnings('NotFound: ChildProcess.spawn (/opt/mcp [REDACTED])'),
      ['opencode_toast_error', 'Plugin crashed', sessionID]]);
    assert.deepEqual(outcome(events), ['completed', undefined]);
  } finally {
    await harness.dispose();
  }
});

test('on a server other clients share, only a notice OpenCode reports for this session\'s directory reaches the turn', async () => {
  const harness = await createOpenCodeAttachHarness({ events: [MCP_TURN], catalogs: mcpCatalogs('NotFound: ChildProcess.spawn (/opt/mcp)') });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    assert.deepEqual(warnings(events), mcpWarnings('NotFound: ChildProcess.spawn (/opt/mcp)'));
    assert.deepEqual(outcome(events), ['completed', undefined]);
  } finally {
    await harness.dispose();
  }
});
