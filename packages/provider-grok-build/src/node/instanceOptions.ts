// ------------------------------------------------------------------------------------------------
//                instanceOptions.ts - JSON configuration and absolute native paths
// ------------------------------------------------------------------------------------------------

import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { z } from 'zod/v4';
import type { GrokBuildInstanceConfiguration, GrokBuildProviderOptions } from '../options.js';

const absolutePath = z.string().refine((value) => isAbsolute(value) && !value.includes('\0'), 'Expected an absolute path.');
const credentialText = z.string().min(1).refine((value) => value.trim().length > 0 && !value.includes('\0'));
const environmentName = z.string().regex(/^[^=\0]+$/u);
const configurationSchema = z.strictObject({
  binaryPath: absolutePath.optional(),
  homePath: absolutePath.optional(),
  credentials: z.union([
    z.literal('harness-login'),
    z.strictObject({ apiKey: credentialText }),
    z.strictObject({ authProviderCommand: credentialText }),
  ]).optional(),
  env: z.record(environmentName, z.string().refine((value) => !value.includes('\0'))).optional(),
  credentialEnvKeys: z.array(environmentName).readonly().optional(),
  catalogWorkingDirectory: absolutePath.optional(),
});

export function parseGrokBuildInstanceConfiguration(input: unknown): GrokBuildInstanceConfiguration {
  return configurationSchema.parse(input === undefined ? {} : input);
}

type ResolvedGrokBuildOptions = GrokBuildProviderOptions
  & Required<Pick<GrokBuildProviderOptions, 'catalogWorkingDirectory' | 'credentials' | 'clientInfo'>>;

export function grokBuildInstanceOptions(defaults: GrokBuildProviderOptions):
  (config: GrokBuildInstanceConfiguration) => ResolvedGrokBuildOptions {
  const { binaryPath, homePath, credentials, env, credentialEnvKeys, catalogWorkingDirectory, limits, clientInfo } = defaults;
  const base = parseGrokBuildInstanceConfiguration({ binaryPath, homePath, credentials, env, credentialEnvKeys, catalogWorkingDirectory });
  for (const value of Object.values(limits ?? {})) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
      throw new RangeError('Grok Build limits must be positive integers below the maximum Node timer interval.');
    }
  }
  return (config: GrokBuildInstanceConfiguration) => {
    const merged = { ...base, ...config };
    return {
      ...defaults,
      ...merged,
      catalogWorkingDirectory: merged.catalogWorkingDirectory ?? homedir(),
      credentials: merged.credentials ?? 'harness-login',
      clientInfo: clientInfo ?? { name: 'agenai-agent-sdk', version: '1.0.0' },
    };
  };
}
