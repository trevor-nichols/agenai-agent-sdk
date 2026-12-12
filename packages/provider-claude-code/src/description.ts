// ------------------------------------------------------------------------------------------------
//                description.ts - Claude Code's installation, sign-in and default capabilities - Dependencies: provider-kit types
// ------------------------------------------------------------------------------------------------

import type { ProviderDescription } from '@agen-ai/provider-kit';

import { createClaudeCodeCapabilities } from './capabilities.js';
import { CLAUDE_CODE_PROVIDER_KEY } from './identity.js';
import { CLAUDE_AGENT_SDK_RECORDED_RELEASE, CLAUDE_CODE_RECORDED_RELEASE } from './recordedReleases.js';

/** The kit's `ProviderDescription`, naming exactly the platforms Claude Code's provider supports. */
export type ClaudeCodeProviderDescription = Readonly<Omit<ProviderDescription, 'platforms'> & {
  readonly platforms: readonly ['darwin', 'linux'];
}>;

/** One value every importer shares, so every object and array in it is frozen. */
function frozen<Value extends object>(value: Value): Value {
  for (const entry of Object.values(value)) if (typeof entry === 'object' && entry !== null) frozen(entry);
  return Object.freeze(value);
}

export const CLAUDE_CODE_PROVIDER_DESCRIPTION: ClaudeCodeProviderDescription = frozen<ClaudeCodeProviderDescription>({
  providerKey: CLAUDE_CODE_PROVIDER_KEY,
  displayName: 'Claude Code',
  harness: {
    kind: 'sdk',
    sdkPackage: '@anthropic-ai/claude-agent-sdk',
    command: 'claude',
    installation: 'Install @anthropic-ai/claude-agent-sdk beside the provider. Claude Code runs from an absolute '
      + "pathToClaudeCodeExecutable, else the first executable claude on the child's PATH, else the binary bundled with the SDK. "
      + 'Readiness reports the detected Claude Code and SDK versions.',
  },
  platforms: ['darwin', 'linux'],
  authentication: {
    apiKey: ['ANTHROPIC_API_KEY'],
    harnessLogin: [
      { flow: 'terminal', label: 'claude auth login, with --claudeai when the installed CLI lists it, run by the user in their own terminal' },
    ],
    external: [
      'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'apiKeyHelper', 'CLAUDE_CODE_USE_BEDROCK', 'AWS_BEARER_TOKEN_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_FOUNDRY_API_KEY',
    ],
  },
  recordedRelease: `${CLAUDE_CODE_RECORDED_RELEASE} (Agent SDK ${CLAUDE_AGENT_SDK_RECORDED_RELEASE})`,
  capabilities: createClaudeCodeCapabilities(),
});
