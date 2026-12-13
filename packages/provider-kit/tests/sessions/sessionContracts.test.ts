// ------------------------------------------------------------------------------------------------
//                sessionContracts.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseAgentInstanceId,
  parseAgentSessionId,
  parseAgentSessionBinding,
} from '@agen-ai/agent-protocol';

import {
  ProviderSessionBindingError,
  assertProviderSessionBinding,
  createProviderRuntimeSessionBinding,
  createProviderSessionBinding,
  type ProviderIdentity,
  type ProviderRunTurnContext,
  createProviderSessionIdentity,
} from '../../src/index.js';

const IDENTITY = Object.freeze({
  instanceId: parseAgentInstanceId('instance:opencode:primary'),
  sessionId: parseAgentSessionId('session:opaque-3'),
});
const PROVIDER_BINDING = parseAgentSessionBinding({
  conversationId: 'conversation-7',
  historyAnchor: 'history-7',
});

test('session binding freezes and compares exact opaque host and provider ownership', () => {
  const identity = createProviderSessionIdentity(IDENTITY);
  const binding = createProviderRuntimeSessionBinding(identity, PROVIDER_BINDING);

  assert.ok(Object.isFrozen(identity));
  assert.ok(Object.isFrozen(binding));
  assert.deepEqual(binding, {
    ...IDENTITY,
    providerBinding: PROVIDER_BINDING,
  });
  assert.doesNotThrow(() =>
    assertProviderSessionBinding(binding, identity, PROVIDER_BINDING),
  );
  assert.throws(
    () =>
      assertProviderSessionBinding(
        binding,
        {
          ...identity,
          sessionId: parseAgentSessionId('session:other'),
        },
        PROVIDER_BINDING,
      ),
    (error: unknown) =>
      error instanceof ProviderSessionBindingError &&
      error.kind === 'identity_mismatch',
  );
  assert.throws(
    () =>
      assertProviderSessionBinding(binding, identity, parseAgentSessionBinding({
        conversationId: 'conversation-8',
      })),
    (error: unknown) =>
      error instanceof ProviderSessionBindingError &&
      error.kind === 'binding_mismatch',
  );
});

test('provider-native session bindings normalize the opaque conversation and optional anchor', () => {
  const native: Pick<ProviderRunTurnContext, 'providerConversationId'> = { providerConversationId: 'native:conversation' };
  const provider: Pick<ProviderIdentity, 'instanceId'> = { instanceId: IDENTITY.instanceId };
  assert.deepEqual(createProviderSessionBinding({ conversationId: native.providerConversationId }), {
    conversationId: 'native:conversation',
  });
  assert.deepEqual(createProviderSessionBinding({ conversationId: native.providerConversationId, historyAnchor: provider.instanceId }), {
    conversationId: 'native:conversation',
    historyAnchor: 'instance:opencode:primary',
  });
  assert.throws(() => createProviderSessionBinding({ conversationId: '' }));
});
