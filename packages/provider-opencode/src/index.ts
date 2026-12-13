// ------------------------------------------------------------------------------------------------
//                index.ts - OpenCode provider identity, options and capabilities - Dependencies: Agent Protocol
// ------------------------------------------------------------------------------------------------

import type { ProviderDescription } from '@agen-ai/provider-kit';

import { createOpenCodeCapabilities, OPENCODE_PROVIDER_KEY } from './capabilities.js';
import { OPENCODE_RECORDED_EVENT_RELEASE } from './recordedRelease.js';

export const OPENCODE_PROVIDER_DESCRIPTION: ProviderDescription & { readonly platforms: readonly ['darwin', 'linux'] } = Object.freeze({
  providerKey: OPENCODE_PROVIDER_KEY,
  displayName: 'OpenCode',
  harness: Object.freeze({
    kind: 'cli',
    command: 'opencode',
    installation: "Install OpenCode with its own installer. The provider speaks OpenCode's 2.x HTTP API. It starts opencode serve "
      + "from binaryPath or the first executable opencode on the child's PATH, or attaches to a server you run. It reads the version "
      + 'from opencode --version and GET /api/info.',
  }),
  platforms: Object.freeze(['darwin', 'linux'] as const),
  authentication: Object.freeze({
    apiKey: Object.freeze([
      'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENCODE_API_KEY',
      'any provider variable OpenCode reads',
    ]),
    harnessLogin: Object.freeze([
      Object.freeze({ flow: 'device_code', label: "A model provider's device-code OAuth" }),
      Object.freeze({ flow: 'browser', label: "A model provider's browser OAuth" }),
    ]),
    external: Object.freeze(["A model provider's configured env list", 'AWS default credential chain for Amazon Bedrock']),
  }),
  recordedRelease: OPENCODE_RECORDED_EVENT_RELEASE,
  capabilities: createOpenCodeCapabilities(),
});

export {
  createOpenCodeCapabilities,
  OPENCODE_PROVIDER_KEY,
  OPENCODE_RUN_INPUT_CAPABILITY,
  OPENCODE_TOKEN_USAGE_CAPABILITY,
} from './capabilities.js';
export type { OpenCodeCredentials, OpenCodeInstanceConfiguration, OpenCodeServerMode } from './options.js';
