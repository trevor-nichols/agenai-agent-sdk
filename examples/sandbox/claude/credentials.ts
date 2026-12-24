// ------------------------------------------------------------------------------------------------
//                credentials.ts - Capture an explicit Anthropic API key before entering the SDK
// ------------------------------------------------------------------------------------------------

import { claudeFields, invalidClaudeInput } from './fields.js';
import type { ClaudeSandboxCredential } from './types.js';

export function parseClaudeCredential(input: unknown): ClaudeSandboxCredential {
  try {
    const { kind, value } = claudeFields(input, new Set(['kind', 'value']));
    if (kind !== 'api_key' || typeof value !== 'string' || !value.isWellFormed()
      || Buffer.byteLength(value) > 8192 || !value.trim() || /[\u0000\r\n]/u.test(value)) invalidClaudeInput();
    return Object.freeze({ kind, value });
  } catch {
    throw new TypeError('Invalid Claude sandbox request. Supply only an explicit Anthropic api_key or use local Claude Code sign-in outside this example.');
  }
}

export function claudeCredentialEnvironment(credential: ClaudeSandboxCredential): Readonly<Record<string, string>> {
  return { ANTHROPIC_API_KEY: credential.value };
}
