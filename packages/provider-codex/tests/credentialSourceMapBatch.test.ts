import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { logCredentialCases } from './support/credentialCaseLog.js';
import { publishedMessageBatch, SOURCES } from './support/credentialReferenceSources.js';
import { sourceMapBatchPlans } from './support/credentialSourceMapPlan.js';

for (const { id, entries, observations } of sourceMapBatchPlans()) {
  test(`all source shapes in one ${id} map`, async (t) => {
    const source = SOURCES.find((source) => source.id === id)!;
    const fixture = await source.build(entries, t);
    const publications = observations.flatMap(({ publications }) => publications);
    assert.deepEqual(await publishedMessageBatch(fixture.config, fixture.env, publications.map(([message]) => message)),
      publications.map(([, expected]) => expected));
    for (const { cell, publications, skipped } of observations) logCredentialCases('source', cell, publications, skipped);
  });
}
