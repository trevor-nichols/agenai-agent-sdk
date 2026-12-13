// ------------------------------------------------------------------------------------------------
//                turnOutcomeMatrix.test.ts - Every combination of Claude's result evidence (checklist 4, 10)
// ------------------------------------------------------------------------------------------------
// No combination Claude Code can produce is a contradiction: the turn's outcome never throws, is always a
// payload the protocol accepts, and is success only from known success evidence with none of failure.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createProviderRuntimeEvent } from '@agen-ai/provider-kit';
import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';

import { claudeCodeTurnOutcome } from '../src/node/session/turn.js';
import { readInstalledSdkTypes } from './support/sdkSurface.js';
import { schemaLiterals } from './support/schemaLiterals.js';

const SUBTYPES = ['success', 'error_during_execution', 'error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries', 'error_brand_new', undefined];
const REASON_OUTCOMES = {
  completed: 'completed', stop_hook_prevented: 'completed', hook_stopped: 'completed', background_requested: 'completed',
  aborted_streaming: 'canceled', aborted_tools: 'canceled',
  blocking_limit: 'failed', rapid_refill_breaker: 'failed', prompt_too_long: 'failed', image_error: 'failed',
  model_error: 'failed', api_error: 'failed', malformed_tool_use_exhausted: 'failed', tool_deferred: 'failed', max_turns: 'failed',
  budget_exhausted: 'failed', structured_output_retry_exhausted: 'failed', tool_deferred_unavailable: 'failed', turn_setup_failed: 'failed',
} satisfies Record<NonNullable<SDKResultMessage['terminal_reason']>, 'completed' | 'failed' | 'canceled'>;
const ERRORS = [true, false, undefined, 'yes'];
const ASSISTANT_ERRORS = [undefined, 'authentication_failed', 'rate_limit', 'unrecognized_error'];

test('every combination of result evidence ends the turn with a valid payload, success only from known success', () => {
  const reasons = [...(schemaLiterals([readInstalledSdkTypes()]).get('terminal_reason') ?? [])];
  assert.deepEqual(reasons.toSorted(), Object.keys(REASON_OUTCOMES).sort(), 'every SDK terminal reason needs a classification');
  const oracle: Readonly<Record<string, 'completed' | 'failed' | 'canceled'>> = REASON_OUTCOMES;
  const reasonCases = [undefined, ...reasons, 'future_terminal_reason'];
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
