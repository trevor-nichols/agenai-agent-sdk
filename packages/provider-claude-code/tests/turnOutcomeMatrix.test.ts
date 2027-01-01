// ------------------------------------------------------------------------------------------------
//                turnOutcomeMatrix.test.ts - Every combination of Claude's result evidence (checklist 4, 10)
// ------------------------------------------------------------------------------------------------
// No combination Claude Code can produce is a contradiction: the turn's outcome never throws, is always a
// payload the protocol accepts, and is success only from known success evidence with none of failure.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createProviderRuntimeEvent } from '@agen-ai/provider-kit';
import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';

import { claudeCodeTurnOutcome } from '../src/node/session/turn.js';
import { openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { editedRecording } from './support/recordings.js';
import { readInstalledSdkTypes } from './support/sdkSurface.js';
import { claudeAgentSdkDirectory, schemaLiterals } from './support/schemaLiterals.js';

const SUBTYPES = ['success', 'error_during_execution', 'error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries', 'error_brand_new', undefined];
const REVIEWED_351 = {
  completed: 'completed', stop_hook_prevented: 'completed', hook_stopped: 'completed', background_requested: 'completed',
  aborted_streaming: 'canceled', aborted_tools: 'canceled',
  blocking_limit: 'failed', rapid_refill_breaker: 'failed', five_hour_line_reached: 'failed', prompt_too_long: 'failed', image_error: 'failed',
  model_error: 'failed', api_error: 'failed', malformed_tool_use_exhausted: 'failed', tool_deferred: 'failed', max_turns: 'failed',
  budget_exhausted: 'failed', structured_output_retry_exhausted: 'failed', tool_deferred_unavailable: 'failed', turn_setup_failed: 'failed',
} as const;
const REASON_OUTCOMES = { ...REVIEWED_351, conversation_ended: 'failed' } as const;
type Outcome = 'completed' | 'failed' | 'canceled';
// A named value can cover more than an older peer exposes. A new SDK reason must still fail compilation.
const installed: Record<NonNullable<SDKResultMessage['terminal_reason']>, Outcome> = REASON_OUTCOMES;
const ERRORS = [true, false, undefined, 'yes'];
const ASSISTANT_ERRORS = [undefined, 'authentication_failed', 'rate_limit', 'unrecognized_error'];

test('every combination of result evidence ends the turn with a valid payload, success only from known success', () => {
  const reasons = [...(schemaLiterals([readInstalledSdkTypes()]).get('terminal_reason') ?? [])];
  assert.ok(reasons.length > 0, 'the installed SDK must declare terminal reasons');
  for (const reason of reasons) assert.ok(Object.hasOwn(installed, reason), `unclassified SDK terminal reason: ${reason}`);
  const known = Object.keys(REASON_OUTCOMES);
  const manifest = JSON.parse(readFileSync(join(claudeAgentSdkDirectory(), 'package.json'), 'utf8'));
  if (manifest.version === '0.3.351') assert.deepEqual(reasons.toSorted(), Object.keys(REVIEWED_351).sort(), 'the reviewed SDK must retain every reason');
  const oracle: Readonly<Record<string, Outcome>> = installed;
  const reasonCases = [undefined, ...known, 'future_terminal_reason'];
  let cases = 0;
  for (const subtype of SUBTYPES) for (const reason of reasonCases) for (const isError of ERRORS) for (const assistantError of ASSISTANT_ERRORS) {
    for (const interrupted of [true, false]) for (const structured of [true, false]) for (const output of [{ capital: 'Paris' }, undefined]) {
      const result = { type: 'result', subtype, terminal_reason: reason, is_error: isError, structured_output: output };
      const label = JSON.stringify({ subtype, reason, isError, assistantError, interrupted, structured, output: output !== undefined });
      const decided = claudeCodeTurnOutcome(result, { interrupted, structuredOutput: structured }, assistantError);
      const payload = { outcome: decided.outcome, structuredOutput: decided.structuredOutput, ...(decided.error ? { error: decided.error } : {}) };
      assert.doesNotThrow(() => createProviderRuntimeEvent({ context: { sessionId: parseAgentSessionId('claude-matrix'), turnId: parseAgentTurnId('turn-1') },
        occurredAt: '2026-11-20T00:00:00.000Z', event: { type: 'turn.completed', payload } as never }), label);
      const classified = reason === undefined ? 'completed' : oracle[reason] ?? 'failed';
      const expected = classified === 'canceled' || (interrupted && subtype === 'error_during_execution') ? 'canceled'
        : subtype === 'success' && isError !== true && assistantError === undefined ? classified : 'failed';
      assert.equal(decided.outcome, expected, label);
      cases += 1;
    }
  }
  assert.equal(cases, SUBTYPES.length * reasonCases.length * ERRORS.length * ASSISTANT_ERRORS.length * 2 * 2 * 2);
});

test('a five-hour stop preserves cancellation, assistant errors and execution limits', () => {
  const stop = (subtype: string, interrupted: boolean, assistantError?: string) => {
    const decided = claudeCodeTurnOutcome({ subtype, is_error: true, terminal_reason: 'five_hour_line_reached' },
      { interrupted, structuredOutput: true }, assistantError);
    return [decided.outcome, decided.error?.category, decided.error?.code];
  };
  assert.deepEqual(stop('success', false), ['failed', 'rate_limited', 'claude_code_five_hour_line_reached']);
  assert.deepEqual(stop('success', false, 'authentication_failed'), ['failed', 'authentication', 'claude_code_authentication_failed']);
  assert.deepEqual(stop('success', false, 'rate_limit'), ['failed', 'rate_limited', 'claude_code_rate_limit']);
  assert.deepEqual(stop('error_max_budget_usd', false), ['failed', 'budget_exhausted', 'claude_code_error_max_budget_usd']);
  assert.deepEqual(stop('error_during_execution', true), ['canceled', undefined, undefined]);
});

test('success-shaped native stops retain partial output and usage without replaying the task', async (t) => {
  for (const [reason, category] of [['conversation_ended', 'provider'], ['five_hour_line_reached', 'rate_limited']] as const) {
    const priorError = claudeCodeTurnOutcome({ subtype: 'success', is_error: false, terminal_reason: reason },
      { interrupted: false, structuredOutput: false }, 'authentication_failed');
    assert.equal(priorError.error?.category, 'authentication');
    const exhausted = claudeCodeTurnOutcome({ subtype: 'error_max_turns', terminal_reason: reason },
      { interrupted: false, structuredOutput: false }, undefined);
    assert.equal(exhausted.error?.category, 'execution_limit');
    const fixture = editedRecording('structured-output', events => {
      const first = events.findIndex(entry => entry.message?.event?.delta?.text === 'The');
      const result = events.findIndex(entry => entry.message?.type === 'result');
      assert.ok(first > 0 && result > first);
      const frame = events[result]!.message;
      assert.equal(frame.subtype, 'success');
      assert.equal(frame.is_error, false);
      frame.terminal_reason = reason;
      frame.result = 'The';
      delete frame.structured_output;
      return [...events.slice(0, first + 1), ...events.slice(result)];
    });
    const { instance, directory, sdk } = await openTestInstance(t, [fixture]);
    const { session } = await openTestSession(instance, directory);
    try {
      const { events } = await runTestTurn(session as never, 'Capital of France?', () => undefined);
      assert.equal(sdk.received.userMessages.length, 1);
      assert.deepEqual(events.flatMap(event => event.type === 'content.delta' && event.payload.streamKind === 'assistant_text'
        ? [event.payload.delta] : []), ['The']);
      const usage = events.filter(event => event.type === 'usage.observed');
      assert.deepEqual(usage.map(event => event.payload.measurement.kind), ['snapshot', 'delta']);
      const detail = usage[1]!.payload.measurement;
      assert.equal(detail.kind, 'delta');
      assert.deepEqual(detail.counters.outputTokens, { kind: 'exact', value: 125 });
      const completed = events.filter(event => event.type === 'turn.completed');
      assert.equal(completed.length, 1);
      const { payload } = completed[0]!;
      assert.equal(payload.outcome, 'failed');
      assert.equal(payload.error?.category, category);
      assert.equal(payload.error?.code, `claude_code_${reason}`);
    } finally {
      await session.close({ reason: 'shutdown' });
    }
  }
});
