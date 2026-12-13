import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { logCredentialCases } from './support/credentialCaseLog.js';
import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { registerSourceMatrix } from './support/credentialSourceCases.js';
import { environmentBatchPlans } from './support/credentialSourceEnvironmentPlan.js';
import { environmentRoutes, isEnvironmentRepresentative, representativeSource } from './support/credentialSourceSelection.js';
import { layers } from './support/redactedLayerReplay.js';

registerSourceMatrix(environmentRoutes.filter(isEnvironmentRepresentative), representativeSource);

for (const { family, env, assignments, observations } of environmentBatchPlans()) {
  test(`every other environment name in ${family} masks its own identity, written form and D56 cuts`, async (t) => {
    if (assignments.length > 0) {
      const home = await layers(t, { '.codex/.env': assignments.join('\n') + '\n' });
      Object.assign(env, { HOME: home, CODEX_HOME: join(home, '.codex') });
    }
    const publications = observations.flatMap(({ publications }) => publications);
    assert.deepEqual(await publishedMessageBatch({}, env, publications.map(([message]) => message)),
      publications.map(([, expected]) => expected));
    for (const { cell, publications } of observations) logCredentialCases('source', cell, publications);
  });
}
