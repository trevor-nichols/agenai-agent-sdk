// ------------------------------------------------------------------------------------------------
//                index.ts - Grok Build provider identity, capabilities and options
// ------------------------------------------------------------------------------------------------

import type { ProviderDescription } from '@agen-ai/provider-kit';

import { createGrokBuildCapabilities } from './capabilities.js';
import { GROK_BUILD_PROVIDER_KEY } from './identity.js';
import { GROK_BUILD_RECORDED_ACP_RELEASE } from './recordedRelease.js';

export const GROK_BUILD_PROVIDER_DESCRIPTION: ProviderDescription & { readonly platforms: readonly ['darwin', 'linux'] } = Object.freeze({
  providerKey: GROK_BUILD_PROVIDER_KEY,
  displayName: 'Grok Build',
  harness: Object.freeze({
    kind: 'cli',
    command: 'grok',
    installation: "Install Grok Build with xAI's installer. The provider runs grok agent stdio using an absolute binaryPath "
      + "or the first executable grok on the child's PATH. It reads the version from grok --version.",
  }),
  platforms: Object.freeze(['darwin', 'linux'] as const),
  authentication: Object.freeze({
    apiKey: Object.freeze(['XAI_API_KEY']),
    harnessLogin: Object.freeze([
      Object.freeze({ flow: 'device_code', label: 'grok login --device-auth' }),
      Object.freeze({ flow: 'browser', label: 'grok login' }),
    ]),
    external: Object.freeze(['GROK_AUTH_PROVIDER_COMMAND (authProviderCommand option)', 'model.api_key', 'model.env_key']),
  }),
  recordedRelease: GROK_BUILD_RECORDED_ACP_RELEASE,
  capabilities: createGrokBuildCapabilities(),
});

export { GROK_BUILD_PROVIDER_KEY } from './identity.js';
export { createGrokBuildCapabilities, type GrokBuildCapabilityOptions } from './capabilities.js';
export type {
  GrokBuildCredentials,
  GrokBuildInstanceConfiguration,
  GrokBuildProviderLimits,
  GrokBuildProviderOptions,
  GrokBuildSessionInput,
} from './options.js';
export type { GrokBuildProcessFactory } from './processContracts.js';

export type {
  GrokBuildControlEffort, GrokBuildControlField, GrokBuildControlMenu, GrokBuildControlModel,
  GrokBuildControlPermissionMode, GrokBuildControlReceipt, GrokBuildControlSelection,
  GrokBuildDenyRule, GrokBuildLaunchOption, GrokBuildSandboxProfile, GrokBuildToolId,
} from './controlTypes.js';
export type { GrokBuildPromptUsage } from './promptUsage.js';
export { parseGrokBuildControlReceipt } from './controlReceipt.js';
