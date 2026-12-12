// ------------------------------------------------------------------------------------------------
//                turnErrors.test.ts - Distinct cancellation and uncertain native outcomes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { ProviderTurnNotStartedError, ProviderTurnUncertaintyError, providerTurnCleanupError } from '../../src/index.js';

test('definitive non-start retains outcome and cause', () => {
  const cause = new Error('pre-dispatch abort');
  const error = new ProviderTurnNotStartedError('canceled', { cause });
  assert.equal(error.name, 'ProviderTurnNotStartedError');
  assert.equal(error.reasonCode, 'agent_provider_turn_not_started');
  assert.equal(error.outcome, 'canceled');
  assert.equal(error.cause, cause);
});

test('cleanup errors cannot make an uncertain native turn definitive', () => {
  const original = new ProviderTurnUncertaintyError();
  const cleanup = new Error('close failed');
  const result = providerTurnCleanupError(original, cleanup);
  assert.ok(result instanceof ProviderTurnUncertaintyError);
  assert.equal(result.reasonCode, 'agent_provider_turn_outcome_uncertain');
  assert.ok(result.cause instanceof AggregateError);
  assert.deepEqual(result.cause.errors, [original, cleanup]);

  const definitive = new Error('refused');
  const aggregate = providerTurnCleanupError(definitive, cleanup);
  assert.ok(aggregate instanceof AggregateError);
  assert.deepEqual(aggregate.errors, [definitive, cleanup]);
});
