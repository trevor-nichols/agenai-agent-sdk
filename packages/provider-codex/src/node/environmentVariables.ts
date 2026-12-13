// ------------------------------------------------------------------------------------------------
//                environmentVariables.ts - The environment Codex inherits (D32)
// ------------------------------------------------------------------------------------------------

import { createHarnessEnvironment } from '@agen-ai/provider-kit/node';

import type { CodexCredentials } from '../options.js';

/**
 * One environment for every Codex process: sessions, readiness, settings probes, logins, quota and
 * environment reads. It starts from the explicit `env` or the application's `process.env`, unchanged,
 * so `HOME`, `XDG_*`, proxies, `SSH_AUTH_SOCK` and Git or TLS settings reach Codex. `CODEX_HOME` is set
 * only for a configured home, `HOME` is never rewritten, and an API key goes in `OPENAI_API_KEY`.
 */
export function createCodexChildEnvironment(input: Readonly<{
  env?: Readonly<Record<string, string>>;
  homePath?: string;
  credentials: CodexCredentials;
}>): NodeJS.ProcessEnv {
  return createHarnessEnvironment({
    ...(input.env === undefined ? {} : { env: { ...input.env } }),
    credentials: {
      ...(input.homePath === undefined ? {} : { CODEX_HOME: input.homePath }),
      ...(input.credentials === 'harness-login' ? {} : { OPENAI_API_KEY: input.credentials.apiKey }),
    },
  });
}

export function codexAuthMode(credentials: CodexCredentials): 'chatgpt' | 'api_key' {
  return credentials === 'harness-login' ? 'chatgpt' : 'api_key';
}
