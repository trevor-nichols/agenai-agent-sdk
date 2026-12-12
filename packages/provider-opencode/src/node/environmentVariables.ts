// ------------------------------------------------------------------------------------------------
//                environmentVariables.ts - The environment every spawned `opencode` receives (D32) - Node.js
// ------------------------------------------------------------------------------------------------

import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import type { OpenCodeCredentials } from '../options.js';

/** The variables OpenCode's server authentication uses; the provider owns them for servers it starts. */
const SERVER_AUTHENTICATION_VARIABLES = Object.freeze(['OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_SERVER_USERNAME']);
const REFUSED_PROVIDER_VARIABLES = new Set([...SERVER_AUTHENTICATION_VARIABLES, 'HOME', 'PATH']);
const XDG_DIRECTORY_VARIABLES = Object.freeze(['XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']);
/** OpenCode's catalog names variables such as `302AI_API_KEY`, so a leading digit is allowed. */
const VARIABLE_NAME = /^[A-Za-z0-9_]{1,128}$/u;
export const OPENCODE_PROVIDER_ENV_MAX_ENTRIES = 32;
export const OPENCODE_PROVIDER_ENV_VALUE_MAX_BYTES = 8_192;

/** OpenCode's server password: 32 random bytes per server, known only to the provider. */
export function createOpenCodeServerPassword(): string {
  return randomBytes(32).toString('base64url');
}

/** Why a credential is refused. The message names the variable, never its value. */
export function openCodeProviderEnvProblem(name: string, value: unknown): string | undefined {
  if (!VARIABLE_NAME.test(name)) return `providerEnv variable ${JSON.stringify(name.slice(0, 64))} is not a valid name.`;
  if (REFUSED_PROVIDER_VARIABLES.has(name)) return `providerEnv may not set ${name}; it is the provider's own or belongs in env.`;
  if (typeof value !== 'string' || value.length === 0) return `providerEnv ${name} must be a non-empty string.`;
  if (Buffer.byteLength(value, 'utf8') > OPENCODE_PROVIDER_ENV_VALUE_MAX_BYTES) return `providerEnv ${name} exceeds 8,192 bytes.`;
  if (/[\0\r\n]/u.test(value)) return `providerEnv ${name} contains a NUL or line break.`;
  return undefined;
}

export interface OpenCodeChildEnvironmentInput {
  /** Replaces the application's environment when given. */
  readonly env?: Readonly<Record<string, string>>;
  readonly homePath?: string;
  readonly credentials?: OpenCodeCredentials;
}

function inherited(input: OpenCodeChildEnvironmentInput): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.env ?? process.env)) if (value !== undefined) base[key] = value;
  for (const key of SERVER_AUTHENTICATION_VARIABLES) delete base[key];
  if (input.homePath !== undefined) {
    for (const key of XDG_DIRECTORY_VARIABLES) delete base[key];
    base.HOME = input.homePath;
  }
  return base;
}

/**
 * The application's environment (or `env`) unchanged, with `homePath` as `HOME`, the server password and any
 * `providerEnv` entries. With `'harness-login'` nothing is added: OpenCode uses its own saved accounts and the
 * provider variables already present. OpenCode and everything it runs can read this environment.
 */
export function createOpenCodeServerEnvironment(input: OpenCodeChildEnvironmentInput & { readonly password: string }): Record<string, string> {
  const env = inherited(input);
  env.OPENCODE_PASSWORD = input.password;
  if (input.credentials !== undefined && input.credentials !== 'harness-login') Object.assign(env, input.credentials.providerEnv);
  return env;
}

/** `opencode --version` gets the same environment without credentials or a password. */
export function createOpenCodeProbeEnvironment(input: OpenCodeChildEnvironmentInput): Record<string, string> {
  return inherited(input);
}

/** OpenCode's own state directory: `$XDG_STATE_HOME/opencode`, else `$HOME/.local/state/opencode`. */
export function openCodeStateDirectory(env: Readonly<Record<string, string | undefined>>): string {
  return join(env.XDG_STATE_HOME ?? join(env.HOME ?? '~', '.local', 'state'), 'opencode');
}

/** Where OpenCode writes `opencode.log`: `$XDG_DATA_HOME/opencode/log`, else `$HOME/.local/share/opencode/log`. */
export function openCodeLogDirectory(env: Readonly<Record<string, string | undefined>>): string {
  return join(env.XDG_DATA_HOME ?? join(env.HOME ?? '~', '.local', 'share'), 'opencode', 'log');
}

/** The OpenCode Go key OpenCode itself receives, from `providerEnv` or the inherited environment. */
export function openCodeGoKey(input: OpenCodeChildEnvironmentInput): string | undefined {
  const key = createOpenCodeServerEnvironment({ ...input, password: '' }).OPENCODE_API_KEY;
  return key ? key : undefined;
}
