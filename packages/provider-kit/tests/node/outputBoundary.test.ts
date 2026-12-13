// ------------------------------------------------------------------------------------------------
//                outputBoundary.test.ts - Optional display policy and exact publication correlation
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentArtifactId, parseAgentProviderKey, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createProviderLifecycleOutput, createProviderRuntimeEvent } from '../../src/index.js';
import {
  containsProviderSensitiveText,
  createProviderPlanArtifactCandidate,
  createProviderPublicationBoundary,
  createRedactingDisplayPolicy,
  providerDisplayText,
} from '../../src/node/index.js';
import { assertNoPublishedSecret, createPublicationFuzzInjector, PUBLICATION_FUZZ_SECRETS } from '../../src/testing/index.js';

const policy = createRedactingDisplayPolicy();
const providerKey = parseAgentProviderKey('fixture');
const boundary = createProviderPublicationBoundary({
  contains: containsProviderSensitiveText,
  displayText: providerDisplayText,
  refuse: (field) => new Error(`Unsafe publication field: ${field}`),
});
const occurredAt = '2026-11-01T00:00:00Z';
const context = { sessionId: parseAgentSessionId('session:fixture'), turnId: parseAgentTurnId('turn:fixture') };

function delta(itemId: string, text: string) {
  return createProviderRuntimeEvent({
    occurredAt,
    context,
    event: { type: 'content.delta', payload: { itemId, streamKind: 'assistant_text', delta: text } },
  });
}

test('publication refuses unsafe identity fields instead of rewriting them', () => {
  assert.throws(() => boundary.publishOutput(delta('xai-Q1w2E3r4T5y6U7i8-item', 'safe text')),
    { message: 'Unsafe publication field: event.payload.itemId' });
  const output = delta('item:ordinary', '  transcript with sk-canary00000008  ');
  const published = boundary.publishOutput(output);
  assert.deepEqual(published, output);
  assert.equal(published.kind === 'event' && published.event.type === 'content.delta' && published.event.payload.delta,
    '  transcript with sk-canary00000008  ');
});

test('display and artifact publication handle every synthetic secret shape', () => {
  for (const secret of PUBLICATION_FUZZ_SECRETS) {
    const injection = createPublicationFuzzInjector(secret);
    const identity = injection.identity();
    const text = injection.text();
    assert.notEqual(identity, text);
    assert.equal(policy(identity, { field: 'itemId', kind: 'identity', providerKey }), undefined);

    const output = boundary.publishOutput(createProviderLifecycleOutput({ type: 'process.started', occurredAt, message: text }));
    assertNoPublishedSecret(output, secret);
    assert.equal(output.kind, 'lifecycle');
    assert.notEqual(output.lifecycle.message, text);

    const candidate = createProviderPlanArtifactCandidate({
      artifactId: parseAgentArtifactId('artifact:plan'), displayName: 'Plan', summary: 'Steps', markdown: text,
    });
    assert.throws(() => boundary.publishOutput({ kind: 'artifact', candidate }), {
      message: 'Unsafe publication field: artifact.source',
    });
  }
  const original = '  ordinary NFC text e\u0301  ';
  assert.equal(policy(original, { field: 'message', kind: 'display', providerKey }), original);
  assert.equal(policy(original, { field: 'itemId', kind: 'identity', providerKey }), original);
});

test('publication fuzz assertions fail when a marker survives', () => {
  for (const secret of PUBLICATION_FUZZ_SECRETS) {
    assert.throws(() => assertNoPublishedSecret({ label: secret.value(3) }, secret), /Published output contained/u);
  }
});
