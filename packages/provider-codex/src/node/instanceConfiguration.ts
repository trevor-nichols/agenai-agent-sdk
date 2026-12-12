// ------------------------------------------------------------------------------------------------
//                instanceConfiguration.ts - Strict per-instance JSON and driver defaults (MS007-D2)
// ------------------------------------------------------------------------------------------------

import { isAbsolute } from 'node:path';
import { z } from 'zod/v4';

import type { CodexCredentials, CodexInstanceConfiguration } from '../options.js';
import type { CodexProviderOptions } from './options.js';

const AbsolutePath = z.string().min(1).max(4_096).refine((value) => isAbsolute(value) && !value.includes('\0'), {
  message: 'Expected an absolute path.',
});

const CodexInstanceConfigurationSchema = z.object({
  binaryPath: AbsolutePath.optional(),
  homePath: AbsolutePath.optional(),
  credentials: z.union([
    z.literal('harness-login'),
    z.object({ apiKey: z.string().min(1).max(8_192) }).strict(),
  ]).optional(),
  env: z.record(z.string(), z.string()).optional(),
  catalogWorkingDirectory: AbsolutePath.optional(),
}).strict();

/** What an instance runs with after its JSON is merged over the driver's defaults. */
export interface ResolvedCodexInstanceConfiguration {
  readonly binaryPath?: string;
  readonly homePath?: string;
  readonly credentials: CodexCredentials;
  readonly env?: Readonly<Record<string, string>>;
  readonly catalogWorkingDirectory?: string;
}

/**
 * Instance values win field by field; `env` is replaced as one value, never merged with the driver's or
 * the application's. Unknown keys are refused. Messages never repeat a value, so an API key is not echoed.
 */
export function createCodexInstanceConfigurationParser(
  defaults: CodexProviderOptions,
): (input: unknown) => ResolvedCodexInstanceConfiguration {
  const driver = CodexInstanceConfigurationSchema.parse(pickInstanceFields(defaults));
  return (input) => resolve({ ...driver, ...CodexInstanceConfigurationSchema.parse(input ?? {}) });
}

function resolve(merged: CodexInstanceConfiguration): ResolvedCodexInstanceConfiguration {
  return Object.freeze({
    ...(merged.binaryPath === undefined ? {} : { binaryPath: merged.binaryPath }),
    ...(merged.homePath === undefined ? {} : { homePath: merged.homePath }),
    credentials: merged.credentials ?? 'harness-login',
    ...(merged.env === undefined ? {} : { env: Object.freeze({ ...merged.env }) }),
    ...(merged.catalogWorkingDirectory === undefined ? {} : { catalogWorkingDirectory: merged.catalogWorkingDirectory }),
  });
}

function pickInstanceFields(options: CodexProviderOptions): CodexInstanceConfiguration {
  const { binaryPath, homePath, credentials, env, catalogWorkingDirectory } = options;
  return Object.fromEntries(Object.entries({ binaryPath, homePath, credentials, env, catalogWorkingDirectory })
    .filter(([, value]) => value !== undefined));
}
