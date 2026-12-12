import { appendFileSync } from 'node:fs';

type CaseIdentity = readonly unknown[];
export type CredentialCase = readonly ['scheme' | 'source', CaseIdentity, 'executed' | 'skipped' | 'masked' | 'visible', unknown?];

export function credentialCaseRecords(
  group: CredentialCase[0], cell: CaseIdentity, publications: readonly (readonly [unknown, string])[], skipped = false,
): CredentialCase[] {
  return [[group, cell, skipped ? 'skipped' : 'executed'], ...publications.map(([input, expected]): CredentialCase =>
    [group, cell, expected.includes('[REDACTED]') ? 'masked' : 'visible', input])];
}

export function logCredentialCases(
  group: 'scheme' | 'source',
  cell: CaseIdentity,
  publications: readonly (readonly [unknown, string])[],
  skipped = false,
): void {
  const path = process.env.AGEN_AI_CASE_LOG;
  if (!path) return;
  appendFileSync(path, credentialCaseRecords(group, cell, publications, skipped).map((record) => JSON.stringify(record) + '\n').join(''));
}
