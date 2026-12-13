// ------------------------------------------------------------------------------------------------
//                environmentObservation.test.ts - Scope and catalog revision gate selected native content
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEffectiveContentId, parseAgentEnvironmentSnapshot } from '@agen-ai/agent-protocol';
import { createProviderEnvironmentObservationScopes } from '../../src/index.js';

function snapshot(environmentId: string, revision = 1) {
  return parseAgentEnvironmentSnapshot({
    schemaVersion: 1,
    environmentId,
    revision: 1,
    content: {
      kind: 'available',
      catalog: { revision, observedAt: '2026-11-01T00:00:00Z', content: [] },
      extent: 'workspace_discovery',
      completeness: 'complete',
      reasons: [],
    },
    commands: { kind: 'unsupported', reasons: [] },
    extensions: { kind: 'unsupported', reasons: [] },
    integrations: { kind: 'unsupported', reasons: [] },
  });
}

test('selection authority follows its current catalog and is retired on invalidation or rebinding', () => {
  const current = snapshot('environment:first');
  const cache = createProviderEnvironmentObservationScopes<string>();
  const scope = cache.bind(current.environmentId);
  scope.snapshot = current;
  scope.fingerprint = 'native inventory';
  scope.observed.set(parseAgentEffectiveContentId('content:skill'), 'handle');
  const selected = cache.captureSelection(scope);

  assert.equal(cache.bind(current.environmentId), scope);
  assert.equal(selected(), true);
  scope.snapshot = snapshot(current.environmentId, 2);
  assert.equal(selected(), false);
  const selectedAgain = cache.captureSelection(scope);
  assert.equal(selectedAgain(), true);
  cache.invalidate();
  assert.equal(selectedAgain(), false);
  assert.equal(scope.observed.size, 0);
  assert.equal(scope.snapshot, null);

  const second = cache.bind(snapshot('environment:second').environmentId);
  assert.equal(cache.isCurrent(scope), false);
  assert.equal(cache.current(), second);
  cache.dispose();
  assert.equal(cache.isCurrent(second), false);
});
