// Place decoded and written fixture text at the source declared by the independent credential matrix.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { AGENT_MCP_SCHEMA, AGENT_PLUGIN_SCHEMA, pluginHome } from './pluginHome.js';
import { layers } from './redactedLayerReplay.js';

export interface Input {
  readonly name: string;
  readonly text: string;
  readonly render: (text: string) => string;
  readonly wire: (text: string) => string;
  readonly constituent?: string;
  readonly scheme?: string;
}
interface Fixture {
  readonly config: Record<string, unknown>;
  readonly env: Record<string, string>;
  readonly origins?: Record<string, unknown>;
  readonly extra?: readonly string[];
}
export type Build = (t: TestContext, input: Input) => Fixture | Promise<Fixture>;

export const env = (home: string) => ({ HOME: home, CODEX_HOME: join(home, '.codex') });
export const environment: (values: Record<string, string>) => Fixture = (values) => ({ config: {}, env: values });
export const valueAt = (path: readonly string[], value: unknown): Record<string, unknown> =>
  path.reduceRight<Record<string, unknown>>((inside, key, index) => ({ [key]: index === path.length - 1 ? value : inside }), {});
export const host = 'http://127.0.0.1:9';
export const proxy = (password: string) => `http://fixture-user:${password}@127.0.0.1:9`;
export const provider = (fields: object) => ({ model_providers: { fixture: { name: 'fixture', ...fields } } });
export const mcp = (fields: object) => ({ mcp_servers: { fixture: { url: host, ...fields } } });
export const external = (fields: object) => ({ type: 'external_account', audience: 'fixture', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
  token_url: host + '/token', credential_source: fields });
export const subjectPath = 'subject.txt';
export const sourceFiles = async (t: TestContext, files: Record<string, string>, config = {}, values = {}) => {
  const home = await layers(t, files);
  return { config, env: { ...env(home), ...values } };
};

export function toml(path: readonly string[], quote?: (text: string) => string, decoded?: (text: string) => unknown, array = false, masked = false): Build {
  return async (t, input) => {
    // JSON-quoted keys are also basic TOML strings and allow arbitrary HTTP header names.
    const dotted = path.map((key) => JSON.stringify(key)).join('.');
    const raw = quote?.(input.render(input.text)) ?? `"${input.render(input.text)}"`;
    const decodedValue = decoded?.(input.wire(input.text)) ?? input.text;
    const value = masked ? '[redacted]' : decodedValue;
    const home = await layers(t, { '.codex/config.toml': `${dotted} = ${array ? `[${raw}]` : raw}\n` });
    return {
      config: valueAt(path, array ? [value] : value),
      env: env(home),
      origins: { [[...path, ...array ? ['0'] : []].join('.')]: { name: { type: 'user', file: join(home, '.codex/config.toml'), profile: null }, version: 'sha256:0' } },
    };
  };
}
export const urlQuote = (pw: string) => `"${proxy(pw)}"`;
export const catalog = ['model_providers', 'fixture', 'model_catalog_url'] as const;

export function stored(path: string, object: (raw: string) => string, config = {}): Build {
  return (t, input) => sourceFiles(t, { [path]: object(input.render(input.text)) }, config);
}

export function tokenFile(variable: string): Build {
  return async (t, input) => {
    const home = await layers(t, { 'token.txt': input.text });
    return environment({ ...env(home), [variable]: join(home, 'token.txt') });
  };
}
export function dotenvFile(name: string, value: string, config = {}): (t: TestContext) => Promise<Fixture> {
  return (t) => sourceFiles(t, { '.codex/.env': `${name}="${value}"\n` }, config);
}

export function assignedHeader(name: string, input: Input, prefix = '', part = input.constituent): string {
  if (part === undefined) return `${name}="${prefix}${input.render(input.text)}"\n`;
  const start = input.text.indexOf(part);
  const before = input.render(input.text.slice(0, start));
  const after = input.render(input.text.slice(start + part.length));
  return `FIXTURE_PIECE="${input.render(part)}"\n${name}="${prefix}${before}\${FIXTURE_PIECE}${after}"\n`;
}

export function plugin(options: { agent?: boolean; server: (input: Input) => string; dotenv?: (input: Input) => string }): Build {
  return async (t, input) => {
    const files = options.agent ? {
      'plugin.json': { $schema: AGENT_PLUGIN_SCHEMA, name: 'fixture', version: '1.0.0' },
      'mcp.json': `{"$schema":${JSON.stringify(AGENT_MCP_SCHEMA)},"mcpServers":{"fixture":${options.server(input)}}}`,
    } : {
      '.codex-plugin/plugin.json': { name: 'fixture' },
      '.mcp.json': `{"mcpServers":{"fixture":${options.server(input)}}}`,
    };
    const home = await pluginHome(t, { fixture: files });
    if (options.dotenv) await writeFile(join(home.codexHome, '.env'), options.dotenv(input));
    return { config: home.config, env: env(home.home) };
  };
}

export function google(t: TestContext, files: Record<string, string>, source: (home: string) => unknown, values: Record<string, string> = {}): Promise<Fixture> {
  return layers(t, files).then(async (home) => {
    const path = join(home, 'account.json');
    const account = source(home);
    await writeFile(path, typeof account === 'string' ? account : JSON.stringify(account));
    return environment({ ...env(home), GOOGLE_APPLICATION_CREDENTIALS: path, ...values });
  });
}
