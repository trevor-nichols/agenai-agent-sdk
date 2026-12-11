import assert from 'node:assert/strict';

import { credentialCaseRecords, type CredentialCase } from './credentialCaseLog.js';
import { verifyReviewedDefault } from './credentialDefaultCoverage.js';
import { sourceMatrixCases } from './credentialSourceCases.js';
import { storeRoutes } from './credentialSourceSelection.js';

export function checkDefaultProofRejectsOmissions(records: readonly CredentialCase[]): void {
  const probe = records.findIndex(([group, cell, state, input]) => group === 'source' && cell[2] === 'batched environment name'
    && state === 'masked' && Array.isArray(input));
  assert.ok(probe >= 0, 'Expected a batched environment split to damage');
  assert.throws(() => verifyReviewedDefault(records.toSpliced(probe, 1)), /Default source differs from the reviewed manifest/u);

  const route = storeRoutes.find(({ key }) => key === 'gcloudProxy');
  assert.ok(route, 'Expected the Python stripping representative');
  // Run the same case planner with the representative omitted by the selector. The retained cases still
  // produce a consistent log, but it is missing the representative's shapes, controls and offsets.
  const selected = [...sourceMatrixCases(route, { allShapes: false, allCuts: false })]
    .flatMap(({ cell, publications, skipped }) => credentialCaseRecords('source', cell, publications, skipped));
  const other = records.filter(([group, [key, label]]) => group !== 'source' || key !== route.key || label !== route.label);
  assert.ok(other.length + selected.length < records.length);
  assert.throws(() => verifyReviewedDefault([...other, ...selected]), /Default source differs from the reviewed manifest/u);
}
