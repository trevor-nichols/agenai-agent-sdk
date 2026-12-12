import type { OpenCodeAmbientLaunch } from './ambient/types.js';
import type { OpenCodeConfigurationContext, OpenCodeCredentialDocument } from './configurationLearning.js';
import type { OpenCodeConfiguredEnvironment } from './credentialVariables.js';

type Report = Readonly<{ providers?: unknown }>;
export type OpenCodeServiceDocument = OpenCodeCredentialDocument & Readonly<{ reported?: never }>;

/** One process's evaluation of a location. Its working directory and the location may differ. */
export type OpenCodeEvaluationContext = Readonly<{ directory: string; documents: readonly OpenCodeCredentialDocument[] }> & (
  | Readonly<{ kind: 'launch'; process: OpenCodeAmbientLaunch; report: Report; configured?: never }>
  | Readonly<{ kind: 'attach'; process?: never; report: Report; configured?: never }>
  | Readonly<{ kind: 'service'; process: OpenCodeAmbientLaunch; configured: OpenCodeConfiguredEnvironment;
    documents: readonly OpenCodeServiceDocument[]; environmentText?: string; report?: never }>
);

export type OpenCodeProcessContext = Exclude<OpenCodeEvaluationContext, { kind: 'attach' }>;
export type OpenCodeServiceContext = Extract<OpenCodeEvaluationContext, { kind: 'service' }>;

export function openCodeReportedContext(input: OpenCodeConfigurationContext, documents: readonly OpenCodeCredentialDocument[],
  report: Report = {}): OpenCodeEvaluationContext {
  const { directory, launched, signal } = input;
  return launched ? { kind: 'launch', directory, documents, report, process: { ...launched, signal } }
    : { kind: 'attach', directory, documents, report };
}
