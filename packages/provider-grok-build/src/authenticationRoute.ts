// ------------------------------------------------------------------------------------------------
//                authenticationRoute.ts - One credential route for all Grok instance ports
// ------------------------------------------------------------------------------------------------

import type { GrokBuildCredentials } from './options.js';

export type GrokBuildAuthMode = 'harness_login' | 'api_key' | 'auth_provider';

export function grokBuildAuthMode(
  credentials?: GrokBuildCredentials,
  env?: Readonly<Record<string, string | undefined>>,
): GrokBuildAuthMode {
  if (credentials !== undefined && credentials !== 'harness-login') {
    return 'apiKey' in credentials ? 'api_key' : 'auth_provider';
  }
  if (env?.XAI_API_KEY) return 'api_key';
  return env?.GROK_AUTH_PROVIDER_COMMAND ? 'auth_provider' : 'harness_login';
}
