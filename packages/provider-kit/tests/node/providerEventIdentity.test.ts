// ------------------------------------------------------------------------------------------------
//                providerEventIdentity.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createProviderLocalEventId,
  createProviderRefs,
} from '../../src/node/index.js';

test('provider event identity retains the characterized SHA-256 truncation', () => {
  assert.equal(
    createProviderLocalEventId('opencode', 'item', 'provider-123'),
    'opencode-item-f11c94dcb44aedbf107b3a9c',
  );
  assert.equal(
    createProviderLocalEventId('grok', 'request', 'provider-123'),
    'grok-request-1240fd763461c52f2635394e',
  );
});

test('provider reference assembly omits absent values and rejects empty input', () => {
  assert.deepEqual(
    createProviderRefs({
      conversationId: 'thread-1',
      turnId: 'turn-1',
      itemId: undefined,
      requestId: 'request-1',
    }),
    {
      conversationId: 'thread-1',
      turnId: 'turn-1',
      requestId: 'request-1',
    },
  );
  assert.equal(createProviderRefs({}), undefined);
});
