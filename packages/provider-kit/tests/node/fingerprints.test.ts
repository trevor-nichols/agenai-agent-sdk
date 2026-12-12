// ------------------------------------------------------------------------------------------------
//                fingerprints.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseAgentIsoDateTime,
  parseAgentEnvironmentContentResult,
  type AgentEnvironmentSnapshot,
} from '@agen-ai/agent-protocol';

import {
  environmentDomainSemanticDigest,
  environmentObservationDigest,
} from '../../src/node/index.js';

const baseContent = (() => {
  const result = parseAgentEnvironmentContentResult({
    kind: 'available',
    catalog: {
      revision: 4,
      observedAt: '2026-09-08T12:00:00.000Z',
      content: [{
        contentId: 'content:review',
        revision: 2,
        kind: 'skill',
        name: 'Review skill',
        summary: 'A native review skill.',
        source: { scope: 'workspace', origin: 'bundled' },
        registration: { kind: 'known', value: true },
        enablement: { kind: 'known', value: true },
        invocation: 'user_and_model',
        modelCallability: { kind: 'known', value: true },
      }],
    },
    extent: 'workspace_discovery',
    completeness: 'complete',
    reasons: [],
  });
  if (result.kind !== 'available') {
    throw new Error('test fixture must be available');
  }
  return result;
})();

type ContentDescriptor = typeof baseContent.catalog.content[number];
type CatalogOverrides = Readonly<{
  readonly revision?: number;
  readonly observedAt?: typeof baseContent.catalog.observedAt;
  readonly content?: readonly (ContentDescriptor & Record<string, unknown>)[];
}>;
type ContentResultOverrides = Omit<Partial<typeof baseContent>, 'catalog'> & Readonly<{
  readonly catalog?: CatalogOverrides;
}>;

function semanticVariant(
  changes: ContentResultOverrides,
): AgentEnvironmentSnapshot['content'] {
  return {
    ...baseContent,
    ...changes,
    catalog: {
      ...baseContent.catalog,
      ...changes.catalog,
    },
  };
}

test('observation digest includes complete observation timestamps', () => {
  const current = { ...baseContent, catalog: { ...baseContent.catalog } };
  const later = {
    ...current,
    catalog: { ...current.catalog, observedAt: '2026-09-08T12:00:01.000Z' },
  };

  assert.notEqual(environmentObservationDigest(current), environmentObservationDigest(later));
});

test('semantic digest ignores only the selected catalog observation time', () => {
  const current = semanticVariant({});
  const later = semanticVariant({
    catalog: { observedAt: parseAgentIsoDateTime('2026-09-08T12:00:01.000Z') },
  });
  const changedRevision = semanticVariant({
    catalog: { revision: baseContent.catalog.revision + 1 },
  });
  const changedName = semanticVariant({
    catalog: {
      content: [{ ...baseContent.catalog.content[0]!, name: 'Changed skill' }],
    },
  });
  const changedAvailability = semanticVariant({
    catalog: {
      content: [{
        ...baseContent.catalog.content[0]!,
        enablement: { kind: 'unknown' },
      }],
    },
  });
  const changedPartialState = semanticVariant({
    completeness: 'partial',
    reasons: ['permission_denied'],
  });

  assert.equal(environmentDomainSemanticDigest(current), environmentDomainSemanticDigest(later));
  assert.notEqual(environmentDomainSemanticDigest(current), environmentDomainSemanticDigest(changedRevision));
  assert.notEqual(environmentDomainSemanticDigest(current), environmentDomainSemanticDigest(changedName));
  assert.notEqual(environmentDomainSemanticDigest(current), environmentDomainSemanticDigest(changedAvailability));
  assert.notEqual(environmentDomainSemanticDigest(current), environmentDomainSemanticDigest(changedPartialState));
});

test('semantic digest retains nested observedAt fields', () => {
  const first = semanticVariant({
    catalog: {
      content: [{
        ...baseContent.catalog.content[0]!,
        metadata: { observedAt: '2026-09-08T12:00:00.000Z' },
      }],
    },
  });
  const second = semanticVariant({
    catalog: {
      content: [{
        ...baseContent.catalog.content[0]!,
        metadata: { observedAt: '2026-09-08T12:00:01.000Z' },
      }],
    },
  });

  assert.notEqual(environmentDomainSemanticDigest(first), environmentDomainSemanticDigest(second));
});
