// ------------------------------------------------------------------------------------------------
//                optionLimits.test.ts - The provider's own limits are positive integers, its timers within Node's delay
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';

const CAPACITIES = ['outputCapacity', 'idleCapacity'] as const;
const TIMERS = ['credentialReadMs', 'contextUsageReadMs', 'probeTimeoutMs', 'interruptGraceMs', 'loginTimeoutMs'] as const;
/** Node's largest timer delay: a longer one fires at once. */
const TIMER_MAX_MS = 2_147_483_647;

test('each of the provider\'s own limits accepts a positive integer and refuses anything else', () => {
  for (const key of [...CAPACITIES, ...TIMERS]) {
    assert.equal(createClaudeCodeProviderDriver({ limits: { [key]: 1_500 } }).providerKey, 'claude_code', key);
    for (const value of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => createClaudeCodeProviderDriver({ limits: { [key]: value } }), { name: 'TypeError' }, `${key} ${value}`);
    }
  }
});

test('a timer limit beyond Node\'s largest delay is refused; the largest is accepted', () => {
  for (const key of TIMERS) {
    assert.equal(createClaudeCodeProviderDriver({ limits: { [key]: TIMER_MAX_MS } }).providerKey, 'claude_code', key);
    assert.throws(() => createClaudeCodeProviderDriver({ limits: { [key]: TIMER_MAX_MS + 1 } }),
      { name: 'TypeError', message: `limits.${key} must be a positive integer of at most ${TIMER_MAX_MS} ms.` }, key);
  }
});
