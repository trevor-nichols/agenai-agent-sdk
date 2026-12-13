// ------------------------------------------------------------------------------------------------
//                identity.ts - Claude Code provider identity - Dependencies: Agent Protocol
// ------------------------------------------------------------------------------------------------

import { parseAgentProviderKey } from '@agen-ai/agent-protocol';

export const CLAUDE_CODE_PROVIDER_KEY = parseAgentProviderKey('claude_code');

/** Configuration field ids; each field offers `claude-default`, which sends nothing to Claude Code. */
export const CLAUDE_CODE_CONFIGURATION_FIELDS = Object.freeze({
  model: 'model',
  effort: 'effort',
  permissionMode: 'permission_mode',
} as const);

export const CLAUDE_CODE_DEFAULT_OPTION_ID = 'claude-default';
