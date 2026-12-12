// ------------------------------------------------------------------------------------------------
//                errors.ts - Provider-written Agent Protocol errors and the provider's own error class
// ------------------------------------------------------------------------------------------------

import type { AgentError, AgentFailureCategory, AgentRecoveryHint } from '@agen-ai/agent-protocol';

import { claudeCodePublishedValue } from './credentials.js';
import { claudeCodeProviderFitted, type ClaudeCodeFitted } from './fit.js';

/** An error with a provider-written message (or fitted text), published from here on: it carries no raw harness text. */
export function claudeCodeError(code: string, message: string | ClaudeCodeFitted, category: AgentFailureCategory = 'provider',
  recovery: AgentRecoveryHint = { kind: 'none' }): AgentError {
  return claudeCodePublishedValue<AgentError>(Object.freeze({ code, message: typeof message === 'string' ? claudeCodeProviderFitted(message) : message,
    category, recovery }));
}

/** A provider failure with a reason code; its message is provider-written and carries no harness text. */
export class ClaudeCodeProviderError extends Error {
  constructor(readonly reasonCode: string, message = 'The Claude Code provider operation failed.', options?: ErrorOptions) {
    super(message, options);
    this.name = 'ClaudeCodeProviderError';
  }
}
