// ------------------------------------------------------------------------------------------------
//                redactedSites.ts - Every value Codex's configuration types `RedactedString` - Dependencies: none
// ------------------------------------------------------------------------------------------------

export type CodexConfigCredentialKey = 'modelBearer' | 'messageBoardBearer' | 'mcpClientSecret' |
  'enterpriseClientSecret' | 'mcpLiteral' | 'processEnvironment' | 'redactedMap' | 'modelQueryParameter' | 'managedHeader' | 'redactedArgument' | 'catalogUrl' | 'oauthUrl';

/** What Codex's `config/read` shows instead of an exporter header's value. */
export const CODEX_REDACTED_MASK = '[redacted]';

export interface CodexRedactedSite {
  readonly key: CodexConfigCredentialKey;
  /** The value's path under `config`, as `config/read`'s `origins` names it (an argument by its index). */
  readonly path: readonly string[];
  /** The entry's name in a named map (exporter headers, a model provider's `http_headers` and `query_params`). */
  readonly name?: string;
  /** An exporter header, which `config/read` shows masked: only its layer holds the value. */
  readonly masked?: true;
  /** What `config/read` shows there. */
  readonly shown: unknown;
}

/** One value at a site Codex types `RedactedString`, with the raw forms an escape gives it in its file. */
export interface CodexRedactedEntry {
  readonly key: CodexConfigCredentialKey;
  /** The entry's name in a named map; a scalar has none. */
  readonly name?: string;
  readonly value: unknown;
  readonly raw: readonly string[];
  readonly syntax?: 'basic' | 'literal';
}

const EXPORTERS = ['exporter', 'trace_exporter', 'metrics_exporter'] as const;

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];

export function codexOAuthUrlSites(oauth: unknown, path: readonly string[]): CodexRedactedSite[] {
  const fields = record(oauth);
  return ['authorization_url', 'token_url', 'device_authorization_url', 'resource']
    .flatMap((name) => typeof fields[name] === 'string' ? [{ key: 'oauthUrl', path: [...path, name], shown: fields[name] }] : []);
}

/** Each site of `config` (a `config/read` result's) whose value Codex types `RedactedString`. */
export function codexRedactedSites(config: Readonly<Record<string, unknown>>): CodexRedactedSite[] {
  const sites: CodexRedactedSite[] = [];
  const otel = record(config.otel);
  for (const kind of EXPORTERS) {
    for (const [variant, exporter] of Object.entries(record(otel[kind]))) {
      for (const [name, shown] of Object.entries(record(record(exporter).headers))) {
        sites.push({ key: 'redactedMap', path: ['otel', kind, variant, 'headers', name], name, masked: true, shown });
      }
    }
  }
  for (const [id, value] of Object.entries(record(config.model_providers))) {
    const provider = record(value);
    for (const [map, key] of [['http_headers', 'redactedMap'], ['query_params', 'modelQueryParameter']] as const) {
      for (const [name, shown] of Object.entries(record(provider[map]))) sites.push({ key, path: ['model_providers', id, map, name], name, shown });
    }
    if (provider.model_catalog_url != null) sites.push({ key: 'catalogUrl', path: ['model_providers', id, 'model_catalog_url'], shown: provider.model_catalog_url });
    const aws = record(provider.aws);
    const gateway = record(provider.gateway_oauth);
    sites.push(...codexOAuthUrlSites(gateway, ['model_providers', id, 'gateway_oauth']));
    const commands = [[provider.auth, ['auth']], [aws.credential_export, ['aws', 'credential_export']], [aws.auth_refresh, ['aws', 'auth_refresh']],
      [gateway.credential_export, ['gateway_oauth', 'credential_export']]] as const;
    for (const [command, at] of commands) {
      list(record(command).args).forEach((shown, index) => sites.push({ key: 'redactedArgument', path: ['model_providers', id, ...at, 'args', String(index)], shown }));
    }
  }
  return sites;
}

/** The unmasked fields whose exact file spelling the decoded config/read response cannot show. */
export function codexLiteralCredentialSites(config: Readonly<Record<string, unknown>>): CodexRedactedSite[] {
  const sites: CodexRedactedSite[] = [];
  const scalar = (key: CodexConfigCredentialKey, path: readonly string[], shown: unknown) => {
    if (typeof shown === 'string') sites.push({ key, path, shown });
  };
  const map = (key: 'mcpLiteral' | 'processEnvironment', path: readonly string[], value: unknown) => {
    for (const [name, shown] of Object.entries(record(value))) {
      if (typeof shown === 'string') sites.push({ key, path: [...path, name], name, shown });
    }
  };
  for (const [id, value] of Object.entries(record(config.model_providers))) {
    const provider = record(value);
    scalar('modelBearer', ['model_providers', id, 'experimental_bearer_token'], provider.experimental_bearer_token);
  }
  for (const [id, value] of Object.entries(record(config.mcp_servers))) {
    const server = record(value);
    const path = ['mcp_servers', id];
    map('mcpLiteral', [...path, 'http_headers'], server.http_headers);
    map('processEnvironment', [...path, 'env'], server.env);
    scalar('mcpClientSecret', [...path, 'oauth', 'client_secret'], record(server.oauth).client_secret);
  }
  map('processEnvironment', ['shell_environment_policy', 'set'], record(config.shell_environment_policy).set);
  scalar('enterpriseClientSecret', ['mcp_enterprise_managed_auth', 'idp', 'client_secret'],
    record(record(config.mcp_enterprise_managed_auth).idp).client_secret);
  const board = (path: readonly string[], layer: Readonly<Record<string, unknown>>) => {
    const feature = ['features', 'multi_agent_v2', 'message_board_remote', 'bearer_token'];
    const value = record(record(record(layer.features).multi_agent_v2).message_board_remote).bearer_token;
    scalar('messageBoardBearer', [...path, ...feature], value);
  };
  board([], config);
  for (const [id, profile] of Object.entries(record(config.profiles))) board(['profiles', id], record(profile));
  return sites;
}
