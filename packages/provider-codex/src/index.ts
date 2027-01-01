// ------------------------------------------------------------------------------------------------
//                index.ts - Codex provider description, options and capabilities - Dependencies: Agent Protocol, Provider Kit
// ------------------------------------------------------------------------------------------------

import { parseAgentProviderKey } from '@agen-ai/agent-protocol';
import type { ProviderDescription } from '@agen-ai/provider-kit';

import { createCodexCapabilities } from './capabilities.js';
import { CODEX_RECORDED_APP_SERVER_RELEASE } from './recordedRelease.js';

export const CODEX_PROVIDER_KEY = parseAgentProviderKey('codex');

export const CODEX_PROVIDER_DESCRIPTION: ProviderDescription & { readonly platforms: readonly ['darwin', 'linux'] } = Object.freeze({
  providerKey: CODEX_PROVIDER_KEY,
  displayName: 'Codex',
  harness: Object.freeze({
    kind: 'cli',
    command: 'codex',
    installation: "Install Codex with OpenAI's installer. The provider runs codex app-server using an absolute binaryPath "
      + "or the first executable codex on the child's PATH. It reads the version from initialize's userAgent.",
  }),
  platforms: Object.freeze(['darwin', 'linux'] as const),
  authentication: Object.freeze({
    apiKey: Object.freeze(['OPENAI_API_KEY']),
    harnessLogin: Object.freeze([
      Object.freeze({ flow: 'device_code', label: 'ChatGPT device code' }),
      Object.freeze({ flow: 'browser', label: "ChatGPT browser redirect to Codex's local callback" }),
    ]),
    external: Object.freeze([
      'CODEX_ACCESS_TOKEN (documented by the vendor; not verified here)',
      "A model provider's env_key",
    ]),
  }),
  recordedRelease: CODEX_RECORDED_APP_SERVER_RELEASE,
  capabilities: createCodexCapabilities(),
});

export { createCodexCapabilities, type CreateCodexCapabilitiesInput } from './capabilities.js';
export { CODEX_TURN_SELECTION_SOURCE, parseCodexTurnSelection, type CodexTurnSelection } from './turnSelection.js';
export type {
  CodexCredentials,
  CodexInstanceConfiguration,
  CodexProviderLimits,
  CodexSessionHome,
  CodexSessionInput,
} from './options.js';
export type {
  CodexControlAccess, CodexControlField, CodexControlMenu, CodexControlModel,
  CodexControlReceipt, CodexControlSelection, CodexControlTier,
} from './controlTypes.js';
export { parseCodexControlReceipt } from './controlReceipt.js';
