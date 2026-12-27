// ------------------------------------------------------------------------------------------------
//                runtimePolicy.ts - Codex launch configuration required by credentials
// ------------------------------------------------------------------------------------------------

import type { CodexAuthMode } from './homeLayout.js';
import { CODEX_OPENAI_API_BASE } from './verification/destination.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface CreateCodexRuntimePolicyOverridesOptions {
  readonly authMode: CodexAuthMode;
  readonly verifiedApiKey?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

// ------------------------------------------------------------------------------------------------
//                Policy
// ------------------------------------------------------------------------------------------------

function tomlString(value: string): string {
  return JSON.stringify(value);
}

// ------------------------------------------------------------------------------------------------
//                Public API
// ------------------------------------------------------------------------------------------------

/** API-key sessions keep the key in memory only; an application-configured base URL is passed through. */
export function createCodexRuntimePolicyOverrides(
  options: CreateCodexRuntimePolicyOverridesOptions,
): readonly string[] {
  if (options.authMode !== 'api_key') return [];
  const openAiBaseUrl = options.verifiedApiKey ? CODEX_OPENAI_API_BASE : options.env?.OPENAI_BASE_URL?.trim();
  return [
    'cli_auth_credentials_store="ephemeral"',
    ...(openAiBaseUrl ? [`openai_base_url=${tomlString(openAiBaseUrl)}`] : []),
  ];
}
