// ------------------------------------------------------------------------------------------------
//                caseLog.ts - The executed cells of a cross-product test, for the coverage proof (EP-20261201-001 D15)
// ------------------------------------------------------------------------------------------------
// With AGEN_AI_CASE_LOG set to a file, every cell a matrix test runs appends one JSON line naming the test file and the
// cell's identity (its factors, and which run of it: the planted value, its ordinary twin or the credential-free baseline);
// a cell a test passes over appends its identity marked skipped. Unset, nothing is written. tests/support/coverageProof.ts
// compares these logs between the old files and their default and exhaustive lanes.

import { appendFileSync } from 'node:fs';
import { basename } from 'node:path';

const LOG = process.env.AGEN_AI_CASE_LOG;
const FILE = basename(process.argv[1] ?? '');

export type CaseIdentity = Readonly<Record<string, string | number | boolean>>;

/** One executed (or skipped) cell of `group`, named by its factors. */
export function logCase(group: string, identity: CaseIdentity, skipped = false): void {
  if (!LOG) return;
  appendFileSync(LOG, `${JSON.stringify({ file: FILE, group, ...identity, ...(skipped ? { skipped: true } : {}) })}\n`);
}

/** What `group`'s selection is computed from, which the coverage proof computes it from again: a line marked evidence, never a cell. */
export function logEvidence(group: string, evidence: Readonly<Record<string, unknown>>): void {
  if (!LOG) return;
  appendFileSync(LOG, `${JSON.stringify({ file: FILE, group, evidence: true, ...evidence })}\n`);
}
