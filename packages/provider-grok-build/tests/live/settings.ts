// ------------------------------------------------------------------------------------------------
//                settings.ts - Shared selection for Grok Build live cases
// ------------------------------------------------------------------------------------------------

import { GROK_BUILD_PROVIDER_DESCRIPTION, GROK_BUILD_PROVIDER_KEY } from '@agen-ai/provider-grok-build';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';

const settings = readLiveSmokeSettings(GROK_BUILD_PROVIDER_KEY, {
  apiKeyVariables: GROK_BUILD_PROVIDER_DESCRIPTION.authentication.apiKey,
});

export const apiKey = process.env.XAI_API_KEY?.trim();
export const binaryPath = settings.enabled ? settings.binaryPath : undefined;

export function skipLiveRoute(route: 'api-key' | 'harness-login'): string | false {
  if (!settings.enabled) return settings.reason;
  if (settings.credentials !== 'both' && settings.credentials !== route) return `${route} route not selected.`;
  if (route === 'api-key' && !apiKey) return 'XAI_API_KEY is unavailable.';
  return false;
}
