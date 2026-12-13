// ------------------------------------------------------------------------------------------------
//                environment.ts - Claude Code's own environment for sessions, status, login and logout
// ------------------------------------------------------------------------------------------------
// D32: start from the inherited environment (or the caller's explicit one), add CLAUDE_CONFIG_DIR only
// when configDir is given and ANTHROPIC_API_KEY only for the key route. Never writes process.env.

import { claudeCodeDeclaredSecrets } from './ambientReader.js';
import { claudeCodeServerSecrets } from './serverSecrets.js';
import { claudeCodeEnvironmentSecrets } from './credentialUrls.js';
import {
  CLAUDE_CODE_PROBE_STRIPPED_VARIABLES, type ClaudeCodeLearnedValue, claudeCodeLearnedText, claudeCodeDeclaredValue, claudeCodeJsonCredentialForms,
} from './credentialVariables.js';
import { nativeRecord } from './sdk/contracts.js';

/** Variables that select a cloud provider route; Claude reads its credentials from that provider's own chain. */
export const CLAUDE_CODE_CLOUD_ROUTE_VARIABLES = Object.freeze([
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
] as const);

export type ClaudeCodeCredentials = Readonly<{ apiKey: string }> | 'harness-login';

export interface ClaudeCodeEnvironments {
  /** Sessions, `auth status`, `auth login` and `auth logout`: all four see the same login. */
  readonly harness: Readonly<Record<string, string>>;
  /** `--version` and `--help` probes: the same environment without any credential variable. */
  readonly probe: Readonly<Record<string, string>>;
  /** Documented credential values of the inherited (or explicit) environment, before the provider's own key. */
  readonly inheritedCredentials: readonly ClaudeCodeLearnedValue[];
  readonly configDir?: string;
}

function snapshot(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const copy: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (typeof value === 'string') copy[name] = value;
  return copy;
}

export function createClaudeCodeEnvironments(input: {
  readonly env?: Readonly<Record<string, string>>;
  readonly credentials: ClaudeCodeCredentials;
  readonly configDir?: string;
  readonly clientApp?: string;
}): ClaudeCodeEnvironments {
  const harness = snapshot(input.env ?? process.env);
  const inheritedCredentials = claudeCodeEnvironmentSecrets(harness);
  if (input.configDir !== undefined) harness.CLAUDE_CONFIG_DIR = input.configDir;
  if (input.credentials !== 'harness-login') harness.ANTHROPIC_API_KEY = input.credentials.apiKey;
  if (input.clientApp !== undefined) harness.CLAUDE_AGENT_SDK_CLIENT_APP = input.clientApp;
  const probe = { ...harness };
  for (const name of CLAUDE_CODE_PROBE_STRIPPED_VARIABLES) delete probe[name];
  return Object.freeze({
    harness: Object.freeze(harness),
    probe: Object.freeze(probe),
    inheritedCredentials: Object.freeze(inheritedCredentials),
    ...(input.configDir === undefined ? {} : { configDir: input.configDir }),
  });
}


/**
 * The values a credential guard replaces, chosen by route and never by a name pattern:
 * the provider's key option; Claude's documented sign-in variables (and header-map secrets) in the final environment and in
 * the inherited one (an inherited key still counts when an explicit key replaces it, because Claude's
 * shells inherit the application's environment); what Claude Code's own `${VAR}` expansion puts into the caller's MCP servers, judged
 * as in Claude's configuration files (configuredCredentials.ts); and the values the application declares secret. Each is also
 * protected as JSON escapes it, as every value read from a file is. Literal ordinary values stay ordinary.
 */
export function claudeCodeCredentialValues(input: {
  readonly environments: ClaudeCodeEnvironments;
  readonly credentials: ClaudeCodeCredentials;
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  readonly extraSecretValues?: readonly string[];
  /** A declared encrypted key, for the background unlocker with every value here that may open it (keyUnlocking.ts). */
  readonly locked?: (block: string, passphrases: readonly string[]) => void;
}): readonly ClaudeCodeLearnedValue[] {
  const values = new Set<ClaudeCodeLearnedValue>();
  if (input.credentials !== 'harness-login' && input.credentials.apiKey) values.add(claudeCodeDeclaredValue('option.apiKey', input.credentials.apiKey));
  for (const value of claudeCodeEnvironmentSecrets(input.environments.harness)) values.add(value);
  for (const value of input.environments.inheritedCredentials) values.add(value);
  for (const server of Object.values(input.mcpServers ?? {})) {
    for (const secret of claudeCodeServerSecrets(undefined, nativeRecord(server), input.environments.harness)) values.add(secret);
  }
  const declared = (input.extraSecretValues ?? []).filter((value): value is string => typeof value === 'string' && value.length > 0);
  // An encrypted declared key may be opened by any other value protected here (a declared passphrase, CLAUDE_CODE_CLIENT_KEY_PASSPHRASE).
  const passphrases = [...declared, ...new Set(Array.from(values, claudeCodeLearnedText))];
  for (const value of declared) for (const form of claudeCodeDeclaredSecrets(value, passphrases, input.locked)) values.add(form);
  // Each also as JSON writes it, the form a tool printing a JSON file holding it shows (a PEM key's line breaks as `\n`).
  return claudeCodeJsonCredentialForms([...values]);
}

/** Claude Code's own log and state locations, named in diagnostics instead of stderr text. */
export function claudeCodeLogLocations(environments: ClaudeCodeEnvironments): readonly string[] {
  const home = environments.harness.HOME;
  const config = environments.configDir ?? (home ? `${home}/.claude` : undefined);
  return config ? [`${config}/debug`, `${config}/projects`] : [];
}
