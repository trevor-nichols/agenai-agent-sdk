// ------------------------------------------------------------------------------------------------
//                credentialVariables.ts - Learn a designated variable from the environment that designates it
// ------------------------------------------------------------------------------------------------

import type { OpenCodeCredentialObservation, OpenCodeLearnCredential, OpenCodeWrittenCredential } from './credentialSources.js';

type Environment = Readonly<Record<string, string | undefined>>;
export type OpenCodeConfiguredEnvironment = ReadonlyMap<string, Readonly<{
  value: string;
  spellings?: readonly OpenCodeWrittenCredential<'json'>[];
}>>;

/** A configured environment entry can carry its own store spelling and a spelling from a later substitution. */
export function openCodeConfiguredEnvironmentObservation(value: string, anyLength: boolean,
  spellings?: readonly OpenCodeWrittenCredential<'json'>[]): Extract<OpenCodeCredentialObservation,
    { source: 'configuredEnvironmentCredential' | 'configuredEnvironmentValue' }> {
  return { source: anyLength ? 'configuredEnvironmentCredential' : 'configuredEnvironmentValue', value, spellings };
}

export function openCodeLearnDesignatedVariables(observe: OpenCodeLearnCredential, env: Environment,
  names: readonly string[], inferred: boolean, configured?: OpenCodeConfiguredEnvironment) {
  for (const name of names) {
    const entry = configured?.get(name);
    observe(entry ? openCodeConfiguredEnvironmentObservation(entry.value, !inferred, entry.spellings)
      : { source: inferred ? 'designatedVariable' : 'documentedVariable', value: env[name] });
  }
}
