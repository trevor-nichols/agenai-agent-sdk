// ------------------------------------------------------------------------------------------------
//                configurationReport.ts - What the running Claude Code reports it loaded
// ------------------------------------------------------------------------------------------------
// `getSettings()` names the settings sources Claude Code loaded, the `env` it applied, its hooks and its merged settings;
// `mcpServerStatus()` names every MCP server it loaded, with its scope, its source and its transport, and its configuration resolved
// where it reports one: never a stdio server's `env`, no configuration for a WebSocket server, and for a managed server its URL's
// origin and `(value set by your organization)` for each header value (both releases' `STt`/`GUt`, 2.1.328 byte 305725058, 2.1.332
// byte 327566822). In both releases a session whose transport persists gets every server with no configuration, and a persisted lane
// that redacts gets only each server's name and status (2.1.328's `nEo` at byte 322923114 under `mpt` at 293760792; 2.1.332's `W9r`
// at 341356120 under `mRt` at 315576597). Either call may be missing or fail, and then reports nothing (configuredCredentials.ts reads
// the files instead). Each reply is handed on the moment it settles, apart from the other.

import { claudeCodeStringFields } from './configurationFiles.js';
import { isNativeRecord, nativeArray, nativeRecord, nativeString, type NativeRecord } from './sdk/contracts.js';

/** The text both releases report in place of a managed server's header values (and of a URL they cannot shorten). */
export const CLAUDE_CODE_ORGANIZATION_VALUE = '(value set by your organization)';

export interface ClaudeCodeReportedServer {
  readonly name: string;
  readonly scope?: string;
  readonly source?: string;
  /** The transport Claude names (its configuration's type, else `stdio`), also where it reports no configuration. */
  readonly transport?: string;
  /** As Claude Code resolved it, the fields `projected` names aside; it reports no stdio `env`. */
  readonly config?: NativeRecord;
  /** The fields Claude reports in place of their values: a managed server's `url` (its origin) and `headers` (the marker). */
  readonly projected?: readonly ('url' | 'headers')[];
}

export interface ClaudeCodeConfigurationReport {
  /** The `env` Claude Code applied from its settings, or undefined when it did not report it. */
  readonly settingsEnv?: Readonly<Record<string, string>>;
  /** Enabled settings sources in native precedence order. An empty list is explicit, absence is unknown. */
  readonly settingsSources?: readonly NativeRecord[];
  /** The hooks Claude Code's settings define, merged, and the `httpHookAllowedEnvVars` it applies to them. */
  readonly hooks?: Readonly<{ hooks: unknown; allowed?: readonly string[] }>;
  readonly servers?: readonly ClaudeCodeReportedServer[];
  /** Claude Code's merged settings, policy from any source (a managed file, the macOS profile, the Windows registry) included. */
  readonly effective?: NativeRecord;
}

export interface ClaudeCodeConfigurationQuery {
  readonly getSettings?: () => Promise<unknown>;
  readonly mcpServerStatus?: () => Promise<unknown>;
}

/** How one reply settled: answered, failed, or not offered by the SDK. */
export type ClaudeCodeReplyOutcome = 'reported' | 'failed' | 'absent';

async function ask(query: ClaudeCodeConfigurationQuery, method: 'getSettings' | 'mcpServerStatus'): Promise<Readonly<{ outcome: ClaudeCodeReplyOutcome; value?: unknown }>> {
  const call = query[method];
  if (typeof call !== 'function') return { outcome: 'absent' };
  try { return { outcome: 'reported', value: await Reflect.apply(call, query, []) }; } catch { return { outcome: 'failed' }; }
}

/** The servers of a status reply (undefined when it is not a list), each as Claude reports it. */
function reportedServers(status: unknown): readonly ClaudeCodeReportedServer[] | undefined {
  return Array.isArray(status) ? status.map(nativeRecord).flatMap((entry): ClaudeCodeReportedServer[] => {
    const name = nativeString(entry.name);
    if (!name) return [];
    const [scope, source, transport] = [nativeString(entry.scope), nativeString(entry.source), nativeString(entry.transport)];
    const config = isNativeRecord(entry.config) ? entry.config : undefined;
    const projected = scope === 'managed' && config && (config.type === 'http' || config.type === 'sse')
      ? [...typeof config.url === 'string' ? ['url' as const] : [], ...isNativeRecord(config.headers) ? ['headers' as const] : []] : [];
    return [{ name, ...(scope ? { scope } : {}), ...(source ? { source } : {}), ...(transport ? { transport } : {}), ...(config ? { config } : {}),
      ...(projected.length ? { projected } : {}) }];
  }) : undefined;
}

/** A reported server's configuration without the fields Claude projected: what it reports for them are no values of the server's. */
export function claudeCodeReportedFields(server: ClaudeCodeReportedServer): NativeRecord | undefined {
  if (!server.config || !server.projected?.length) return server.config;
  return Object.fromEntries(Object.entries(server.config).filter(([field]) => !server.projected!.includes(field as 'url' | 'headers')));
}

/** A managed server's URL as both releases report it (`Gsl`/`cQl`, 2.1.328 byte 284794140): its origin, `/…` after it when more followed. */
export function claudeCodeProjectedUrl(url: string): string {
  // Not URL.canParse: once Node 22 optimizes it, it rejects a flat one-byte string with a non-ASCII character, which the parser accepts.
  let parsed: URL;
  try { parsed = new URL(url); } catch { return CLAUDE_CODE_ORGANIZATION_VALUE; }
  if (parsed.origin === 'null' || parsed.protocol === 'blob:') return CLAUDE_CODE_ORGANIZATION_VALUE;
  return parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '' ? `${parsed.origin}/\u2026` : parsed.origin;
}

/** What the settings reply reports: the `env` Claude applied, its sources, its hooks and its merged settings. */
export type ClaudeCodeSettingsReport = Pick<ClaudeCodeConfigurationReport, 'settingsEnv' | 'settingsSources' | 'hooks' | 'effective'>;

function settingsReport(settings: NativeRecord): ClaudeCodeSettingsReport {
  const effective = nativeRecord(settings.effective);
  const allowed = Array.isArray(effective.httpHookAllowedEnvVars) ? { allowed: nativeArray(effective.httpHookAllowedEnvVars)
    .filter((name): name is string => typeof name === 'string') } : {};
  const sources = nativeArray(settings.sources).filter(isNativeRecord);
  const listed = sources.length > 0 || (Array.isArray(settings.sources) && settings.sources.length === 0);
  return { settingsEnv: claudeCodeStringFields(effective.env), ...(listed ? { settingsSources: sources } : {}),
    hooks: { hooks: effective.hooks, ...allowed }, effective };
}

/** Each reply of the report as soon as it settles, apart from the other: what it reports, or how it failed. */
export interface ClaudeCodeReplyObservers {
  readonly onRawSettings?: (value: unknown) => void;
  readonly onStatus?: (outcome: ClaudeCodeReplyOutcome, servers: readonly ClaudeCodeReportedServer[] | undefined) => void;
  readonly onSettings?: (outcome: ClaudeCodeReplyOutcome, settings: ClaudeCodeSettingsReport | undefined) => void;
}

/** What the running Claude Code reports it loaded, each reply handed to `observers` as it settles. */
export async function readClaudeCodeConfigurationReport(query: ClaudeCodeConfigurationQuery, observers: ClaudeCodeReplyObservers = {}): Promise<ClaudeCodeConfigurationReport> {
  const status = ask(query, 'mcpServerStatus').then((reply) => {
    const servers = reply.outcome === 'reported' ? reportedServers(reply.value) : undefined;
    observers.onStatus?.(servers ? 'reported' : reply.outcome === 'absent' ? 'absent' : 'failed', servers);
    return servers;
  });
  const settings = ask(query, 'getSettings').then((reply) => {
    observers.onRawSettings?.(reply.value);
    const reported = isNativeRecord(reply.value) ? settingsReport(reply.value) : undefined;
    observers.onSettings?.(reported ? 'reported' : reply.outcome === 'absent' ? 'absent' : 'failed', reported);
    return reported;
  });
  const [reported, servers] = await Promise.all([settings, status]);
  return { ...reported, ...(servers ? { servers } : {}) };
}
