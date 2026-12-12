// ------------------------------------------------------------------------------------------------
//                runtimePolicy.ts - Codex launch configuration required by credentials
// ------------------------------------------------------------------------------------------------

import type { CodexAuthMode } from './homeLayout.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface CreateCodexRuntimePolicyOverridesOptions {
  readonly authMode: CodexAuthMode;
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
  const openAiBaseUrl = options.env?.OPENAI_BASE_URL?.trim();
  return [
    'cli_auth_credentials_store="ephemeral"',
    ...(openAiBaseUrl ? [`openai_base_url=${tomlString(openAiBaseUrl)}`] : []),
  ];
}
