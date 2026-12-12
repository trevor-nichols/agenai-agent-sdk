import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type { CredentialCase } from './credentialCaseLog.js';

type Group = CredentialCase[0];
const reviewedGroups = ['scheme', 'source'] as const;
const { groups } = JSON.parse(readFileSync(new URL('./credentialDefaultManifest.json', import.meta.url), 'utf8')) as {
  groups: Record<Group, { records: number; sha256: string }>;
};

/** Each digest covers the exact reviewed case and publication records, including their multiplicity. */
export function verifyReviewedDefault(records: readonly CredentialCase[]): void {
  for (const group of reviewedGroups) {
    const actual = records.filter(([name]) => name === group).map((record) => JSON.stringify(record)).sort();
    const sha256 = createHash('sha256').update(actual.join('\n')).digest('hex');
    assert.deepEqual({ records: actual.length, sha256 }, groups[group], `Default ${group} differs from the reviewed manifest`);
  }
}
