// ------------------------------------------------------------------------------------------------
//                publicApi.typecheck.ts - The root description and capability factory as an application compiles them
// ------------------------------------------------------------------------------------------------

import type { AgentCapabilities } from '@agen-ai/agent-protocol';
import { CLAUDE_CODE_PROVIDER_DESCRIPTION, createClaudeCodeCapabilities } from '@agen-ai/provider-claude-code';
import type { ProviderDescription } from '@agen-ai/provider-kit';

/** True only when each type is assignable to the other. */
type Exactly<Actual, Expected> = [Actual] extends [Expected] ? ([Expected] extends [Actual] ? true : false) : false;

export const description: ProviderDescription = CLAUDE_CODE_PROVIDER_DESCRIPTION;
export const platforms: Exactly<typeof CLAUDE_CODE_PROVIDER_DESCRIPTION.platforms, readonly ['darwin', 'linux']> = true;
export const factoryInput: Exactly<Parameters<typeof createClaudeCodeCapabilities>,
  [input?: { readonly credentials?: 'harness-login' | 'api-key' }]> = true;
export const defaults: AgentCapabilities = createClaudeCodeCapabilities();
