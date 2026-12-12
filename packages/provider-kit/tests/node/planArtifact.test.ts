// ------------------------------------------------------------------------------------------------
//                planArtifact.test.ts - Plan validation and stable artifact bytes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentArtifactId } from '@agen-ai/agent-protocol';
import {
  assertProviderPlanMarkdown,
  createProviderPlanArtifactCandidate,
  normalizeProviderPlanMetadata,
} from '../../src/node/index.js';

test('a valid Markdown plan exposes its literal bytes before the reference can be published', () => {
  const markdown = '## Plan\n\n- [ ] Read the [guide](https://example.invalid/docs).\n';
  assert.doesNotThrow(() => assertProviderPlanMarkdown({ markdown }));
  const candidate = createProviderPlanArtifactCandidate({
    artifactId: parseAgentArtifactId('artifact:plan'),
    displayName: 'Plan',
    summary: 'Read the guide.',
    markdown,
  });
  assert.equal(candidate.delivery, 'required_before_reference');
  assert.deepEqual(candidate.descriptor, {
    artifactId: 'artifact:plan', kind: 'plan', displayName: 'Plan', mediaType: 'text/markdown; charset=utf-8',
    summary: 'Read the guide.',
    byteSize: 63,
    digest: { algorithm: 'sha256', value: 'e808255d8b2f4f2c68b9993d56c92a19c0ebe2c87fe4eb3ff9d22c1e87819362' },
  });
  assert.equal(candidate.source.kind === 'bytes' && Buffer.from(candidate.source.bytes).toString('utf8'), markdown);
  assert.equal(normalizeProviderPlanMetadata('  Plan ✦  version 2 ! '), 'Plan version 2!');
});

test('plan validation rejects unsafe renderer inputs, empty plans and oversized UTF-8 text', () => {
  for (const markdown of [
    '<p>Markup</p>',
    '[documentation](https://user:fixture@example.invalid/docs)',
    'Private location: /fixture/nondisplay',
    'Do not publish example%2Dconversation',
  ]) {
    assert.throws(() => assertProviderPlanMarkdown({ markdown, providerIdentifiers: ['example-conversation'] }), {
      code: 'plan_markdown_unsafe',
    });
  }
  assert.throws(() => assertProviderPlanMarkdown({ markdown: '[id]: https://example.invalid/docs' }), { code: 'plan_markdown_empty' });
  assert.throws(() => assertProviderPlanMarkdown({ markdown: 'ééé', maximumBytes: 5 }), { code: 'plan_markdown_oversized' });
});
