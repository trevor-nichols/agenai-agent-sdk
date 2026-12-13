// ------------------------------------------------------------------------------------------------
//                environmentVariables.ts - Inherited Grok environment and native credential modes
// ------------------------------------------------------------------------------------------------

import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHarnessEnvironment } from '@agen-ai/provider-kit/node';
import { GROK_BUILD_SIGN_IN_ENV_KEYS } from './credentials.js';
import type { GrokBuildInstanceConfiguration } from '../options.js';

export function createGrokBuildChildEnvironment(config: GrokBuildInstanceConfiguration, probe = false) {
  const env = Object.fromEntries(Object.entries(createHarnessEnvironment({ env: config.env }))
    .filter((entry): entry is [string, string] => entry[1] !== undefined));
  if (config.homePath !== undefined) env.GROK_HOME = config.homePath;
  const credentials = config.credentials;
  if (probe) {
    for (const name of [...GROK_BUILD_SIGN_IN_ENV_KEYS, ...(config.credentialEnvKeys ?? [])]) delete env[name];
  } else if (credentials && credentials !== 'harness-login') {
    if ('apiKey' in credentials) {
      env.XAI_API_KEY = credentials.apiKey;
      delete env.GROK_AUTH_PROVIDER_COMMAND;
    } else {
      env.GROK_AUTH_PROVIDER_COMMAND = credentials.authProviderCommand;
      delete env.XAI_API_KEY;
    }
  }
  return Object.freeze(env);
}

export function grokBuildLogPaths(env: Readonly<Record<string, string>>): readonly string[] {
  const home = env.GROK_HOME ?? join(env.HOME ?? homedir(), '.grok');
  return Object.freeze([join(home, 'logs'), ...(env.GROK_LOG_FILE ? [env.GROK_LOG_FILE] : [])]);
}
