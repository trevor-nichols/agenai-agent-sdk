// ------------------------------------------------------------------------------------------------
//                liveSmoke.ts - Shared opt-in settings for installed-harness tests
// ------------------------------------------------------------------------------------------------

import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import type { ProviderDescription } from '../description.js';

type LoginFlow = ProviderDescription['authentication']['harnessLogin'][number]['flow'];
export type LiveSmokeCredentials = 'api-key' | 'harness-login' | 'both';

export type LiveSmokeSettings =
  | Readonly<{ enabled: false; reason: string }>
  | Readonly<{
      enabled: true;
      credentials: LiveSmokeCredentials;
      keepWorkspace: boolean;
      timeoutMs: number;
      workspace?: string;
      model?: string;
      loginFlow?: LoginFlow;
      binaryPath?: string;
    }>;

const binaryVariables = new Map([
  ['codex', 'AGEN_AI_CODEX_BINARY'],
  ['grok_build', 'AGEN_AI_GROK_BUILD_BINARY'],
  ['opencode', 'AGEN_AI_OPENCODE_BINARY'],
  ['claude_code', 'AGEN_AI_CLAUDE_CODE_EXECUTABLE'],
]);
const apiKeyVariables = new Map([
  ['codex', ['OPENAI_API_KEY']],
  ['grok_build', ['XAI_API_KEY']],
  ['opencode', ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENCODE_API_KEY']],
  ['claude_code', ['ANTHROPIC_API_KEY']],
  ['cursor_sdk', ['GROK_BUILD_API_KEY', 'CURSOR_API_KEY']],
]);

function existingAbsoluteDirectory(value: string): boolean {
  if (!isAbsolute(value)) return false;
  try {
    return statSync(value, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

function skip(reason: string): LiveSmokeSettings {
  return { enabled: false, reason };
}

export function readLiveSmokeSettings(providerKey: string, input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly apiKeyVariables?: readonly string[];
} = {}): LiveSmokeSettings {
  const env = input.env ?? process.env;
  if (env.AGEN_AI_LIVE_SMOKE !== '1') return skip('Set AGEN_AI_LIVE_SMOKE=1 to run paid live smokes.');
  const providers = env.AGEN_AI_LIVE_SMOKE_PROVIDERS?.split(',').map((value) => value.trim()).filter(Boolean);
  if (providers?.length && !providers.includes(providerKey)) {
    return skip('Provider is outside AGEN_AI_LIVE_SMOKE_PROVIDERS.');
  }

  const workspace = env.AGEN_AI_LIVE_SMOKE_WORKSPACE?.trim() || undefined;
  if (workspace !== undefined && !existingAbsoluteDirectory(workspace)) {
    return skip('AGEN_AI_LIVE_SMOKE_WORKSPACE must name an existing absolute directory.');
  }
  const rawTimeout = env.AGEN_AI_LIVE_SMOKE_TIMEOUT_MS?.trim() || '300000';
  const timeoutMs = Number(rawTimeout);
  if (!/^\d+$/u.test(rawTimeout) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    return skip('AGEN_AI_LIVE_SMOKE_TIMEOUT_MS must be a positive millisecond timer duration.');
  }

  const configuredCredentials = env.AGEN_AI_LIVE_SMOKE_CREDENTIALS?.trim() || undefined;
  const keyVariables = input.apiKeyVariables ?? apiKeyVariables.get(providerKey) ?? [];
  const credentials = configuredCredentials ?? (keyVariables.some((name) => env[name]?.trim()) ? 'both' : 'harness-login');
  if (credentials !== 'both' && credentials !== 'api-key' && credentials !== 'harness-login') {
    return skip('AGEN_AI_LIVE_SMOKE_CREDENTIALS must be api-key, harness-login, or both.');
  }
  const loginFlow = env.AGEN_AI_LIVE_SMOKE_LOGIN_FLOW?.trim() || undefined;
  if (loginFlow !== undefined && loginFlow !== 'device_code' && loginFlow !== 'browser' && loginFlow !== 'terminal') {
    return skip('AGEN_AI_LIVE_SMOKE_LOGIN_FLOW must be device_code, browser, or terminal.');
  }
  const binaryVariable = binaryVariables.get(providerKey);
  const binaryPath = binaryVariable === undefined ? undefined : env[binaryVariable]?.trim() || undefined;
  if (binaryPath !== undefined && !isAbsolute(binaryPath)) {
    return skip('The harness executable override must be an absolute path.');
  }
  const model = env.AGEN_AI_LIVE_SMOKE_MODEL?.trim() || undefined;

  return {
    enabled: true,
    credentials,
    keepWorkspace: env.AGEN_AI_LIVE_SMOKE_KEEP === '1',
    timeoutMs,
    ...(workspace === undefined ? {} : { workspace }),
    ...(model === undefined ? {} : { model }),
    ...(loginFlow === undefined ? {} : { loginFlow }),
    ...(binaryPath === undefined ? {} : { binaryPath }),
  };
}
