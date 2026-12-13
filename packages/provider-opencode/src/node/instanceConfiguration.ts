// ------------------------------------------------------------------------------------------------
//                instanceConfiguration.ts - Strict JSON instance configuration (MS009-D2) - Node.js
// ------------------------------------------------------------------------------------------------

import { isAbsolute } from 'node:path';

import type { OpenCodeCredentials, OpenCodeInstanceConfiguration } from '../options.js';
import { OPENCODE_PROVIDER_ENV_MAX_ENTRIES, openCodeProviderEnvProblem, type OpenCodeChildEnvironmentInput } from './environmentVariables.js';

export type OpenCodeServerSetting =
  | Readonly<{ kind: 'spawn' }>
  | Readonly<{ kind: 'attach'; url: string; password?: string; stateDirectory?: string }>;

export interface ParsedOpenCodeConfiguration {
  readonly server: OpenCodeServerSetting;
  readonly binaryPath?: string;
  readonly credentials: OpenCodeCredentials;
  /** What every spawned `opencode` inherits: `env` or the application's, `homePath`, credentials. */
  readonly environment: OpenCodeChildEnvironmentInput;
  readonly catalogWorkingDirectory?: string;
}

/** Names the field, never its value. */
export class OpenCodeConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpenCodeConfigurationError';
  }
}

const FIELDS = new Set(['binaryPath', 'homePath', 'credentials', 'env', 'server', 'catalogWorkingDirectory']);
const PROCESS_FIELDS = ['binaryPath', 'homePath', 'credentials', 'env'] as const;
const ENV_MAX_ENTRIES = 4_096;

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new OpenCodeConfigurationError(`${field} must be an object.`);
  return value as Readonly<Record<string, unknown>>;
}

function strictKeys(value: Readonly<Record<string, unknown>>, allowed: ReadonlySet<string>, field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new OpenCodeConfigurationError(`${field} has an unknown field ${JSON.stringify(key.slice(0, 64))}.`);
  }
}

function absolutePath(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) throw new OpenCodeConfigurationError(`${field} must be an absolute path.`);
  return value;
}

function strings(value: unknown, field: string, maximum: number): Readonly<Record<string, string>> {
  const entries = Object.entries(record(value, field));
  if (entries.length > maximum) throw new OpenCodeConfigurationError(`${field} has more than ${maximum} entries.`);
  for (const [key, entry] of entries) {
    if (typeof entry !== 'string' || key.includes('=') || key.includes('\0') || entry.includes('\0')) {
      throw new OpenCodeConfigurationError(`${field} entry ${JSON.stringify(key.slice(0, 64))} must be a string without NUL.`);
    }
  }
  return Object.freeze(Object.fromEntries(entries)) as Readonly<Record<string, string>>;
}

function credentials(value: unknown): OpenCodeCredentials {
  if (value === undefined || value === 'harness-login') return 'harness-login';
  const shape = record(value, 'credentials');
  strictKeys(shape, new Set(['providerEnv']), 'credentials');
  const entries = Object.entries(record(shape.providerEnv, 'credentials.providerEnv'));
  if (entries.length === 0 || entries.length > OPENCODE_PROVIDER_ENV_MAX_ENTRIES) {
    throw new OpenCodeConfigurationError(`credentials.providerEnv must have 1 to ${OPENCODE_PROVIDER_ENV_MAX_ENTRIES} entries.`);
  }
  for (const [name, entry] of entries) {
    const problem = openCodeProviderEnvProblem(name, entry);
    if (problem) throw new OpenCodeConfigurationError(`credentials.${problem}`);
  }
  return Object.freeze({ providerEnv: Object.freeze(Object.fromEntries(entries)) as Readonly<Record<string, string>> });
}

function server(value: unknown): OpenCodeServerSetting {
  if (value === undefined) return { kind: 'spawn' };
  const shape = record(value, 'server');
  if (shape.kind === 'spawn') {
    strictKeys(shape, new Set(['kind']), 'server');
    return { kind: 'spawn' };
  }
  if (shape.kind !== 'attach') throw new OpenCodeConfigurationError('server.kind must be "spawn" or "attach".');
  strictKeys(shape, new Set(['kind', 'url', 'password', 'stateDirectory']), 'server');
  let url: URL;
  try { url = new URL(String(shape.url)); } catch { throw new OpenCodeConfigurationError('server.url must be an absolute http: or https: URL.'); }
  if (typeof shape.url !== 'string' || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new OpenCodeConfigurationError('server.url must be an absolute http: or https: URL without credentials, query or fragment.');
  }
  if (shape.password !== undefined && (typeof shape.password !== 'string' || shape.password.length === 0 || /[\0\r\n]/u.test(shape.password))) {
    throw new OpenCodeConfigurationError('server.password must be a non-empty string without NUL or line breaks.');
  }
  return Object.freeze({
    kind: 'attach' as const, url: url.href.replace(/\/+$/u, ''),
    ...(shape.password === undefined ? {} : { password: shape.password as string }),
    ...(shape.stateDirectory === undefined ? {} : { stateDirectory: absolutePath(shape.stateDirectory, 'server.stateDirectory') }),
  });
}

/** Driver options give defaults; `driverConfiguration` overrides them field by field. */
export function parseOpenCodeInstanceConfiguration(input: unknown, defaults: OpenCodeInstanceConfiguration = {}): ParsedOpenCodeConfiguration {
  const given = input === undefined || input === null ? {} : record(input, 'driverConfiguration');
  strictKeys(given, FIELDS, 'driverConfiguration');
  const merged: Readonly<Record<string, unknown>> = { ...defaults, ...given };
  const mode = server(merged.server);
  if (mode.kind === 'attach') {
    const field = PROCESS_FIELDS.find((name) => given[name] !== undefined || (defaults as Record<string, unknown>)[name] !== undefined);
    if (field) throw new OpenCodeConfigurationError(`${field} configures a process the provider does not start in attach mode.`);
  }
  const homePath = merged.homePath === undefined ? undefined : absolutePath(merged.homePath, 'homePath');
  const env = merged.env === undefined ? undefined : strings(merged.env, 'env', ENV_MAX_ENTRIES);
  const auth = credentials(merged.credentials);
  return Object.freeze({
    server: mode,
    ...(merged.binaryPath === undefined ? {} : { binaryPath: absolutePath(merged.binaryPath, 'binaryPath') }),
    credentials: auth,
    environment: Object.freeze({ ...(env ? { env } : {}), ...(homePath ? { homePath } : {}), credentials: auth }),
    ...(merged.catalogWorkingDirectory === undefined ? {}
      : { catalogWorkingDirectory: absolutePath(merged.catalogWorkingDirectory, 'catalogWorkingDirectory') }),
  });
}
