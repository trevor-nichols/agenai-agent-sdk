// ------------------------------------------------------------------------------------------------
//                environmentVariables.ts - The environment Codex inherits (D32)
// ------------------------------------------------------------------------------------------------

import { createHarnessEnvironment } from '@agen-ai/provider-kit/node';

import type { CodexCredentials } from '../options.js';
import { codexTrimCredential, codexGenuineSchemeToken } from './credentialNames.js';
import { codexAuthorizationToken } from './streamCredentials.js';
import { CODEX_OPENAI_API_BASE } from './verification/destination.js';

const competingKey = /^(?:OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN)$/iu;
const routeOverride = /^(?:(?:https?|all)_proxy|openai_api_base|codex_.*(?:proxy|base_url|provider)|azure_openai_.*|openai_(?:organization|org_id|project|project_id))$/iu;

export function checkCodexNativeLoginEnvironment(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) {
    if (competingKey.test(name) || routeOverride.test(name) || name.toUpperCase() === 'OPENAI_BASE_URL') {
      throw new TypeError('Verified Codex native login cannot use alternate credentials or destinations.');
    }
  }
}

/** Check the effective launch again after resolving the executable, directory and optional session home. */
export function checkCodexKeyLaunch(
  key: string, env: NodeJS.ProcessEnv, paths: readonly (string | undefined)[], verified: boolean,
): void {
  const trimmed = codexTrimCredential(key).text;
  const protectedKey = (codexGenuineSchemeToken(trimmed) ?? codexAuthorizationToken(trimmed))?.text ?? trimmed;
  const containsKey = (text?: string) => text?.includes(protectedKey);
  if (paths.some(containsKey)) throw new TypeError('Codex launch options cannot carry the API key.');
  for (const [name, value] of Object.entries(env)) {
    if (competingKey.test(name) || containsKey(name) || containsKey(value)) {
      throw new TypeError('Codex stdio-only key delivery conflicts with the launch environment.');
    }
    if (verified && (routeOverride.test(name)
      || (name.toUpperCase() === 'OPENAI_BASE_URL' && (name !== 'OPENAI_BASE_URL' || value !== CODEX_OPENAI_API_BASE)))) {
      throw new TypeError('Codex destination override is incompatible with verification.');
    }
  }
}

/**
 * One environment for every Codex process: sessions, readiness, settings probes, logins, quota and
 * environment reads. It starts from the explicit `env` or the application's `process.env`, unchanged,
 * so `HOME`, `XDG_*`, proxies, `SSH_AUTH_SOCK` and Git or TLS settings reach Codex. `CODEX_HOME` is set
 * only for a configured home. Explicit keys normally go in `OPENAI_API_KEY` as well as the native login.
 */
export function createCodexChildEnvironment(input: Readonly<{
  env?: Readonly<Record<string, string>>;
  homePath?: string;
  credentials: CodexCredentials;
}>, stdioOnly = false): NodeJS.ProcessEnv {
  const env = createHarnessEnvironment({
    ...(input.env === undefined ? {} : { env: { ...input.env } }),
    credentials: {
      ...(input.homePath === undefined ? {} : { CODEX_HOME: input.homePath }),
      ...(stdioOnly || input.credentials === 'harness-login' ? {} : { OPENAI_API_KEY: input.credentials.apiKey }),
    },
  });
  if (stdioOnly && !input.env) {
    for (const name of Object.keys(env)) if (competingKey.test(name)) delete env[name];
  }
  return env;
}

export function codexAuthMode(credentials: CodexCredentials): 'chatgpt' | 'api_key' {
  return credentials === 'harness-login' ? 'chatgpt' : 'api_key';
}
