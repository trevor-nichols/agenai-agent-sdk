// ------------------------------------------------------------------------------------------------
//                credentialSites.ts - Where Codex's configuration holds or names a credential, as the census records - Dependencies: streamCredentials
// ------------------------------------------------------------------------------------------------

import { codexHttpHeaderName, codexHttpHeaderValue } from './credentialHttp.js';
import { codexTrimCredential } from './credentialNames.js';
import { codexSelectsAwsChain, type CodexAmbientCredentials } from './ambientCredentials.js';
import { codexFormValue, codexNativeText, codexPercentComponent, codexQuotedText, codexUrlSpans, codexWhatwgFormSpelling, type CodexSpellingSource } from './credentialSpellings.js';
import {
  CODEX_INFERRED_CREDENTIAL_LENGTH, codexAdmittedReading, codexFloored, codexHeaderSecrets, codexReadScalar, codexReadStored,
  type CodexLearnedValue,
} from './credentialValues.js';
import type { CodexTokenRange } from './streamCredentials.js';
import type { CodexPluginServers } from './pluginServers.js';
import { codexFieldSpelling, codexStoreSpelling } from './storeFields.js';
import type { CodexRedactedLayers } from './redactedLayers.js';
import { CODEX_REDACTED_MASK as CODEX_MASK, codexLiteralCredentialSites, codexRedactedSites, type CodexRedactedEntry } from './redactedSites.js';

type HeaderVariable = 'mcpEnvironmentHeader' | 'modelEnvironmentHeader' | 'forwardedVariable';
type EnvironmentSource = HeaderVariable | 'nativeVariable' | 'libraryVariable' | 'designatedVariable' | 'proxyPassword' | 'otlpList';

/** The provider's credential set, fed by the sites Codex's configuration names. */
export interface CodexCredentialSink {
  readonly environment: (key: EnvironmentSource, name: string) => CodexSpellingSource | undefined;
  readonly learn: (values: readonly CodexLearnedValue[]) => void;
  readonly substitutions: (name: string, values: readonly CodexLearnedValue[], token?: CodexTokenRange) => void;
  readonly variable: (name: unknown, floor?: number) => void;
}

/** Configuration whose values only Codex sees leaves output protection partial, and says so once per process. */
export const CODEX_CONFIGURATION_CREDENTIALS_UNTRACED = 'codex_configuration_credentials_untraced';

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const entries = (value: unknown) => Object.values(record(value)).map(record);
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];

/** One header grammar for literal, masked, environment-filled and OTLP entries. */
export function learnCodexHeader(name: string, source: CodexSpellingSource, sink: CodexCredentialSink, variable?: string): void {
  const { values, schemes } = codexHeaderSecrets(name, source, variable);
  const learned = values.flatMap((value) => codexReadStored(value));
  sink.learn(learned);
  if (variable !== undefined) sink.substitutions(variable, learned, schemes[0]?.[1]);
}



/** Codex's RedactedString, including the exact TOML representation and URL component spans. */
export function learnCodexRedactedEntry(entry: CodexRedactedEntry, sink: CodexCredentialSink): void {
  const { key, name, value } = entry;
  if (typeof value !== 'string') return;
  const source = codexQuotedText(key, value, entry.raw, entry.syntax);
  if (name !== undefined) {
    learnCodexHeader(name, source, sink);
    return;
  }
  if (key !== 'oauthUrl') sink.learn(codexReadScalar(source));
  if (key !== 'catalogUrl' && key !== 'oauthUrl') return;
  const url = codexUrlSpans(value);
  if (url?.password !== undefined) sink.learn(codexReadScalar(codexPercentComponent('catalogPassword', source, url.password)));
  for (const part of url?.query ?? []) sink.learn(codexReadScalar(codexPercentComponent('catalogQuery', source, part)));
}

/** Codex skips a blank variable and an invalid header name or value before it sends a header. */
function headerMap(key: HeaderVariable, map: unknown, sink: CodexCredentialSink): void {
  for (const [header, variable] of Object.entries(record(map))) {
    if (typeof variable !== 'string' || !codexHttpHeaderName(header)) continue;
    const source = sink.environment(key, variable);
    if (source === undefined || !codexTrimCredential(source.text).text
      || !codexHttpHeaderValue(source.text)) continue;
    learnCodexHeader(header, source, sink, variable);
  }
}

/** Codex forwards a local variable from its environment. A remote one comes from the executor. */
function forwarded(variables: unknown, sink: CodexCredentialSink): void {
  for (const entry of list(variables)) {
    const name = typeof entry === 'string' ? entry : record(entry).source === 'remote' ? undefined : record(entry).name;
    if (typeof name !== 'string') continue;
    const source = sink.environment('forwardedVariable', name);
    if (source !== undefined) learnCodexHeader(name, source, sink, name);
  }
}

function proxyVariables(config: Readonly<Record<string, unknown>>, sink: CodexCredentialSink): void {
  for (const profile of entries(config.permissions)) {
    const mitm = record(record(profile.network).mitm);
    for (const action of entries(mitm.actions)) {
      for (const header of list(action.inject_request_headers)) sink.variable(record(header).secret_env_var);
      const sigv4 = record(action.aws_sigv4);
      for (const key of ['secret_access_key', 'session_token']) sink.variable(record(sigv4[key]).env_var);
      for (const replacement of list(record(action.body_secret_substitution).replacements)) sink.variable(record(record(replacement).secret).env_var);
    }
  }
}

function features(layer: Readonly<Record<string, unknown>>, sink: CodexCredentialSink): void {
  const featureSet = record(layer.features);
  for (const provider of entries(record(featureSet.network_proxy).credentials)) {
    for (const name of list(provider.env)) sink.variable(name);
  }
  const board = record(record(featureSet.multi_agent_v2).message_board_remote);
  sink.variable(board.bearer_token_env_var);
}

/** Environment sources shared by configuration and Codex-format plugin definitions. */
function learnServerEnvironment(server: Readonly<Record<string, unknown>>, sink: CodexCredentialSink): void {
  sink.variable(server.bearer_token_env_var);
  headerMap('mcpEnvironmentHeader', server.env_http_headers, sink);
  forwarded(server.env_vars, sink);
}

/** Enabled plugins' MCP definitions. A cache entry Codex may not load keeps the inferred value floor. */
export function learnCodexPluginCredentials(servers: CodexPluginServers, sink: CodexCredentialSink): void {
  const spelling = (owner: object, name: string) =>
    servers.literals === undefined ? [] : codexFieldSpelling(servers.literals, owner, name);
  const literals = (key: 'pluginLiteral' | 'pluginEnvironment', map: unknown, into: CodexCredentialSink) => {
    const fields = record(map);
    for (const [name, value] of Object.entries(fields)) {
      if (typeof value === 'string') learnCodexHeader(name, codexStoreSpelling(key, value, spelling(fields, name)), into);
    }
  };
  const floored: CodexCredentialSink = {
    ...sink,
    learn: (values) => sink.learn(codexFloored(values, CODEX_INFERRED_CREDENTIAL_LENGTH)),
    variable: (name) => sink.variable(name, CODEX_INFERRED_CREDENTIAL_LENGTH),
  };
  for (const { server, unloaded } of servers.codex) {
    const into = unloaded ? floored : sink;
    const oauth = record(server.oauth);
    const clientSecret = oauth.client_secret;
    if (typeof clientSecret === 'string') {
      into.learn(codexReadScalar(codexStoreSpelling('pluginClientSecret', clientSecret, spelling(oauth, 'client_secret'))));
    }
    literals('pluginLiteral', server.http_headers, into);
    literals('pluginEnvironment', server.env, into);
    learnServerEnvironment(server, into);
  }
  for (const { server, unloaded } of servers.agent) {
    const into = unloaded ? floored : sink;
    literals('pluginLiteral', server.headers, into);
    literals('pluginEnvironment', server.env, into);
    forwarded(server.env_vars, into);
  }
}

/** Codex sends a configured OAuth client secret with that same entry's client ID. */
function learnCodexOAuthClient(key: 'mcpClientSecret' | 'enterpriseClientSecret', oauth: unknown, sink: CodexCredentialSink): void {
  const { client_id: id, client_secret: secret } = record(oauth);
  if (typeof id !== 'string' || codexTrimCredential(id).text === '' || typeof secret !== 'string') return;
  const source = codexWhatwgFormSpelling(codexQuotedText(key, secret, []));
  const admitted = codexReadScalar(source);
  if (!admitted.some((value) => codexAdmittedReading(value) !== undefined)) return;
  sink.learn(admitted);
  const basic = Buffer.from(codexFormValue(id) + ':' + codexFormValue(secret), 'utf8').toString('base64');
  sink.learn(codexReadScalar(codexNativeText('oauthBasic', basic)));
}

/** Learn the sites Codex reports in config/read. Reported strings already have their file quoting decoded. */
export function learnCodexConfigurationCredentials(config: Readonly<Record<string, unknown>>, sink: CodexCredentialSink): void {
  proxyVariables(config, sink);
  features(config, sink);
  for (const profile of entries(config.profiles)) features(profile, sink);
  for (const provider of entries(config.model_providers)) {
    sink.variable(provider.env_key);
    headerMap('modelEnvironmentHeader', provider.env_http_headers, sink);
  }
  for (const server of entries(config.mcp_servers)) {
    learnServerEnvironment(server, sink);
    learnCodexOAuthClient('mcpClientSecret', server.oauth, sink);
  }
  learnCodexOAuthClient('enterpriseClientSecret', record(config.mcp_enterprise_managed_auth).idp, sink);
  for (const { key, name, shown, masked } of [...codexRedactedSites(config), ...codexLiteralCredentialSites(config)]) {
    if (masked && shown === CODEX_MASK) continue;
    learnCodexRedactedEntry({ key, ...(name === undefined ? {} : { name }), value: shown, raw: [] }, sink);
  }
}

const present = (value: unknown) => value !== undefined && value !== null;

function untracedServer(server: Readonly<Record<string, unknown>>, prefix: string, sites: Set<string>): void {
  if (present(server.http_headers_helper)) sites.add(`${prefix}.http_headers_helper`);
  if (list(server.env_vars).some((entry) => record(entry).source === 'remote')) sites.add(`${prefix}.env_vars (remote)`);
}

/**
 * Configured sites whose values only Codex sees: a command it runs, a file it reads, a token it obtains, an exporter
 * header (which Codex masks) from a layer the provider cannot read, a plugin's definitions the provider could not read,
 * or a store `ambient` found only Codex can read. Without an ambient read, the AWS chain of a selected provider counts
 * as unseen, and without a read of the layers every exporter header does.
 */
export function codexUntracedCredentialSites(
  config: Readonly<Record<string, unknown>>,
  plugins?: CodexPluginServers,
  ambient?: Pick<CodexAmbientCredentials, 'untraced'>,
  layers?: Pick<CodexRedactedLayers, 'unread'>,
): readonly string[] {
  const sites = new Set<string>(ambient?.untraced ?? []);
  for (const provider of entries(config.model_providers)) {
    for (const field of ['auth', 'credential_file']) {
      if (present(provider[field])) sites.add(`model_providers.*.${field}`);
    }
    // Since 0.172.0 a gateway's token can also come from a command Codex runs, which prints it.
    const gateway = provider.gateway_oauth;
    if (present(gateway)) sites.add(present(record(gateway).credential_export) ? 'model_providers.*.gateway_oauth.credential_export' : 'model_providers.*.gateway_oauth');
  }
  if (present(record(config.otel).headers_helper)) sites.add('otel.headers_helper');
  if (!ambient && codexSelectsAwsChain(config)) sites.add('model_providers.*.aws');
  for (const server of entries(config.mcp_servers)) untracedServer(server, 'mcp_servers.*', sites);
  for (const { server } of plugins?.codex ?? []) untracedServer(server, 'plugins.*.mcpServers.*', sites);
  if (plugins?.unread) sites.add('plugins.*.mcpServers (unread)');
  for (const profile of entries(config.permissions)) {
    // The MITM proxy's CA key file lies in a setting config/read does not report.
    if (present(record(profile.network).mitm)) sites.add('permissions.*.network.mitm_ca.private_key_file');
    for (const action of entries(record(record(profile.network).mitm).actions)) {
      if (list(action.inject_request_headers).some((header) => present(record(header).secret_file))) {
        sites.add('permissions.*.network.mitm.actions.*.inject_request_headers.secret_file');
      }
      const sigv4 = record(action.aws_sigv4);
      if (['secret_access_key', 'session_token'].some((key) => present(record(sigv4[key]).file))) {
        sites.add('permissions.*.network.mitm.actions.*.aws_sigv4 (file)');
      }
      if (list(record(action.body_secret_substitution).replacements).some((replacement) => present(record(record(replacement).secret).file))) {
        sites.add('permissions.*.network.mitm.actions.*.body_secret_substitution (file)');
      }
    }
  }
  const exporterHeaders = codexRedactedSites(config).some(({ masked }) => masked);
  if (exporterHeaders && (layers?.unread ?? true)) sites.add('otel.*.*.headers (unread layer)');
  return [...sites];
}
