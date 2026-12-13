// ------------------------------------------------------------------------------------------------
//                reportedServers.ts - The MCP servers Claude Code reports, read against their definitions - Dependencies: serverSecrets
// ------------------------------------------------------------------------------------------------
// Claude's `mcpServerStatus()` report decides which definition a server is: one whose every native field is what Claude reported.
// The report carries no stdio `env`, no configuration for a WebSocket server, and only a projection of a managed server's URL and
// headers (configurationReport.ts); a definition supplies those. While its definition is not yet read (configuredCredentials.ts), a
// server is judged by what its reply alone decides, and the rest waits for the definition.

import { claudeCodeAddOAuthClient } from './ambientClaudeTokens.js';
import { AUTHORIZATION_HEADER, claudeCodeNameKind, isCredentialKind } from './credentialGrammar.js';
import type { ClaudeCodeLearnedValue } from './credentialVariables.js';
import {
  claudeCodeReportedOptions, claudeCodeServerDefinitions, type ClaudeCodeInventoryServer, type ClaudeCodeServerDefinition,
} from './configurationFiles.js';
import {
  claudeCodeProjectedUrl, claudeCodeReportedFields, type ClaudeCodeConfigurationReport, type ClaudeCodeReportedServer,
} from './configurationReport.js';
import type { ClaudeCodeConfigurationContext } from './configuredCredentials.js';
import { claudeCodeAsWritten, claudeCodeConfiguredEnvironment, claudeCodeDecided, claudeCodeExpand } from './expansion.js';
import { nativeRecord, type NativeRecord } from './sdk/contracts.js';
import { claudeCodeServerSecrets, positions, remote, type Position } from './serverSecrets.js';

/** Scopes whose servers no file defines and no expansion fills: claude.ai's connectors and the application's in-process servers. */
const UNDEFINED_SCOPES = new Set(['claudeai', 'sdk']);

/**
 * A server whose credential Claude may keep in its secure storage: a claude.ai connector (Claude's sign-in), or an SSE or HTTP server
 * without an authorization header of the member's, which Claude gives its OAuth provider.
 */
const keepsSignIn = (definition: NativeRecord | undefined) => definition !== undefined && (definition.type === 'claudeai-proxy'
  || ((definition.type === 'sse' || definition.type === 'http')
    && !Object.keys(nativeRecord(definition.headers)).some((name) => name.toLowerCase() === 'authorization')));

/** A definition's transport as Claude's schema reads it: `streamable-http` is `http`, a definition with no type and a command is stdio. */
const transport = (record: NativeRecord): string | undefined => (record.type === 'streamable-http' ? 'http'
  : typeof record.type === 'string' ? record.type : typeof record.command === 'string' ? 'stdio' : undefined);

/** A record's OAuth metadata, its members in one order, for comparing as Claude reports it beside the definition. */
const oauth = (record: NativeRecord) => JSON.stringify(Object.entries(nativeRecord(record.oauth)).sort(([a], [b]) => a.localeCompare(b)));

/** Whether Claude reports `position` only in projection (a managed server's URL by its origin, its header values by the marker). */
const projection = (position: Position, projected: readonly string[]) =>
  (position.at === 'url' && projected.includes('url')) || (position.map === 'headers' && projected.includes('headers'));

/**
 * Whether a definition of the reported transport is what Claude reported: the same OAuth metadata, and, expanded as Claude expands it,
 * exactly the reported text at every position (a stdio `env` is never reported); where Claude projects a field, whether the definition
 * projects to what it reported: its header names, its URL's origin.
 */
function agrees(definition: NativeRecord, config: NativeRecord, env: Readonly<Record<string, string | undefined>>, literal = false,
  projected: readonly string[] = []): boolean {
  if (oauth(definition) !== oauth(config)) return false;
  const expand = (position: Position) => (literal ? claudeCodeAsWritten(position.text) : claudeCodeExpand(position.text, env, { remoteSink: remote(position) }));
  const names = (record: NativeRecord) => Object.keys(nativeRecord(record.headers)).sort().join('\n');
  if (projected.includes('headers') && names(definition) !== names(config)) return false;
  const url = positions(definition, false).find((position) => position.at === 'url');
  if (projected.includes('url') && (!url || claudeCodeProjectedUrl(expand(url).text) !== config.url)) return false;
  const reported = new Map(positions(config, false).filter((position) => !projection(position, projected)).map((position) => [position.at, position.text]));
  const own = positions(definition, false).filter((position) => !projection(position, projected));
  return own.length === reported.size && own.every((position) => {
    const resolved = reported.get(position.at);
    const expanded = expand(position);
    return resolved !== undefined && claudeCodeReportedOptions(expanded.text, resolved, expanded.syntax) !== undefined;
  });
}

/**
 * Reported text that may hold reference syntax (any `$`, as `${NAME}` and an expander's bare `$NAME`): a reference Claude left as
 * written, a settings value it inserted as written, or bytes an expansion put there, which only a definition tells apart.
 */
const REFERENCE = /\$/u;

/**
 * What a reply decides of a server whose definition is not yet read, its report taken as Claude wrote it: its URL, and each header
 * whose name holds a credential term, each without reference syntax. A value under another name may be ordinary: only the definition
 * tells.
 */
function admitted(fields: NativeRecord): NativeRecord {
  const headers = Object.entries(nativeRecord(fields.headers)).filter(([name, value]) => typeof value === 'string' && !REFERENCE.test(value)
    && (AUTHORIZATION_HEADER.test(name) || isCredentialKind(claudeCodeNameKind(name))));
  return { ...(typeof fields.url === 'string' && !REFERENCE.test(fields.url) ? { url: fields.url } : {}), headers: Object.fromEntries(headers) };
}

/** Whether `fields` hold a non-empty URL or header value that `decided` left to the definition. */
const omits = (fields: NativeRecord, decided: NativeRecord) => (typeof fields.url === 'string' && fields.url !== '' && decided.url === undefined)
  || Object.entries(nativeRecord(fields.headers)).some(([name, value]) => typeof value === 'string' && value !== '' && !Object.hasOwn(nativeRecord(decided.headers), name));

/** Whether `template` supplies every field Claude projected of `server` (its URL, each header it names). */
const supplies = (server: ClaudeCodeReportedServer, template: ClaudeCodeServerDefinition) => (server.projected ?? []).every((field) => (field === 'url'
  ? typeof template.definition.url === 'string'
  : Object.keys(nativeRecord(server.config?.headers)).every((name) => Object.hasOwn(nativeRecord(template.definition.headers), name))));

/** What the files read so far leave open: a definition not yet read (`lookupPending`), a settings file's spelling (`spellingsPending`). */
export type ClaudeCodeServersPhase = Readonly<{ lookupPending: boolean; spellingsPending: boolean }>;

/**
 * The credentials of every server Claude reports (else of every definition `inventory` holds), each read against its definitions,
 * of each project definition Claude still reads, and of each server managed policy defines; `clients` gains each OAuth client ID.
 * `keychain`: a server whose sign-in Claude may keep in its secure storage.
 */
export function claudeCodeServersReported(report: ClaudeCodeConfigurationReport, context: ClaudeCodeConfigurationContext, inventory: readonly ClaudeCodeInventoryServer[],
  env: Readonly<Record<string, string>>, clients: Map<string, Set<string>>, phase: ClaudeCodeServersPhase): Readonly<{ values: ClaudeCodeLearnedValue[]; keychain: boolean }> {
  const values: ClaudeCodeLearnedValue[] = [];
  let keychain = false;
  const chosen = new Set<NativeRecord>();
  for (const server of (report.servers ?? inventory) as readonly (ClaudeCodeReportedServer & { found?: ClaudeCodeServerDefinition })[]) {
    // What Claude reported of the server: its configuration without the fields it projects, whose reported text is no value.
    const fields = claudeCodeReportedFields(server);
    const reported = server.transport ?? (server.config ? transport(server.config) : undefined);
    const definable = !UNDEFINED_SCOPES.has(server.scope ?? server.source ?? '') && server.transport !== 'sdk';
    // A definition of another transport cannot supply what Claude left out (a file changed after Claude loaded it).
    const defined = server.found ? [server.found] : claudeCodeServerDefinitions(inventory, server);
    const candidates = defined.filter((candidate) => server.found || reported === undefined || transport(candidate.definition) === reported);
    // Each definition is matched on its own: one whose expansion consults a name not yet final cannot be matched until it is
    // (`undefined`, which waits), and takes nothing from another's definite match.
    const decided = server.config ? candidates.map((candidate) => claudeCodeDecided(env, () => agrees(candidate.definition, server.config!,
      claudeCodeConfiguredEnvironment(env, candidate.env), candidate.literal, server.projected), undefined)) : [];
    const matching = candidates.filter((_, index) => decided[index] === true);
    const outstanding = decided.includes(undefined);
    // Of the definitions a server may have, those whose every native field is what Claude reported, each judged with its own
    // declarations where they cannot be told apart; else (none outstanding) the one Claude loads first.
    const found = matching[0] ?? (outstanding ? undefined : candidates[0]);
    const templates = matching.length ? matching : found ? [found] : [];
    claudeCodeAddOAuthClient(clients, server.name, fields);
    if (!found && (phase.lookupPending || outstanding)) {
      // Its definition is not read yet, or not decidable yet: what the reply alone decides is learned now, and what the definition
      // decides waits for it, as do the fields the report leaves out (a stdio server's `env`, a configuration it gives none) or projects.
      const subset = fields ? admitted(fields) : undefined;
      if (fields && subset) values.push(...claudeCodeServerSecrets(subset, undefined, env));
      if (fields && subset && omits(fields, subset)) context.onWaiting?.('value');
      if (definable && (!server.config || server.projected?.length || reported === 'stdio')) context.onWaiting?.('fields');
      continue;
    }
    for (const template of templates) chosen.add(template.definition);
    const onUntraced = () => context.onUntraced?.(server.name);
    for (const template of templates) claudeCodeAddOAuthClient(clients, server.name, template.definition);
    // The application's servers count toward the keychain once Claude reports them.
    if ((report.servers || server.scope !== 'dynamic') && (keepsSignIn(server.config) || keepsSignIn(found?.definition))) keychain = true;
    if ((found?.definition ?? server.config)?.headersHelper !== undefined) onUntraced();
    if (report.servers && definable && (found ? !templates.every((template) => supplies(server, template))
      : !server.config || server.projected?.length || reported === 'stdio')) {
      // Fields the report leaves out (a stdio server's `env`, a configuration it gives none) or projects, which no definition supplies.
      if (context.onWaiting) context.onWaiting('fields');
      else context.onFieldsHidden?.(server.name);
    }
    // A report alone cannot show what an expansion put there.
    if (!found && report.servers && definable && server.config && !server.projected?.length) onUntraced();
    if (defined.length && server.config && !matching.length) {
      // Which of the two Claude uses cannot be told: both are learned, and the server is untraced.
      context.onDiverged?.(server.name);
      onUntraced();
      if (found) values.push(...claudeCodeServerSecrets(fields, undefined, env, found.sensitive, onUntraced, context.beforeStart === true));
      // A definition of another transport supplies no field of the report, and is read on its own.
      for (const other of defined.filter((candidate) => !candidates.includes(candidate))) {
        chosen.add(other.definition);
        values.push(...claudeCodeServerSecrets(undefined, other.definition, claudeCodeConfiguredEnvironment(env, other.env), other.sensitive,
          onUntraced, context.beforeStart === true, other.literal));
      }
    }
    for (const template of templates.length ? templates : [undefined]) {
      const learned = claudeCodeServerSecrets(fields, template?.definition, template ? claudeCodeConfiguredEnvironment(env, template.env) : env,
        template?.sensitive, onUntraced, context.beforeStart === true, template?.literal);
      // Until managed policy's file is read, its server is Claude's effective settings' own, whose file spelling has not joined it.
      if (phase.spellingsPending && template?.literal && learned.length) context.onWaiting?.('value');
      values.push(...learned);
    }
  }
  // A project definition of a name Claude reports from its project scope that the server was not found by (a nearer file's
  // overrides it, or Claude skips it): Claude still reads and expands it.
  const reportedProject = (name: string) => report.servers?.some((server) => server.name === name && (server.scope ?? server.source) === 'project') ?? true;
  for (const { name, scope, found } of inventory) {
    if (scope === 'project' && !chosen.has(found.definition) && reportedProject(name)) {
      values.push(...claudeCodeServerSecrets(undefined, found.definition, env, undefined, () => undefined, context.beforeStart === true));
    }
  }
  // Managed policy's servers, which Claude's effective settings define explicitly: each is read whatever the status list holds (one
  // that leaves it out, or names it without its scope); the list still decides the definitions it names.
  for (const { scope, found } of inventory) {
    if (scope !== 'managed' || chosen.has(found.definition)) continue;
    chosen.add(found.definition);
    const learned = claudeCodeServerSecrets(undefined, found.definition, env, found.sensitive, () => undefined, context.beforeStart === true, found.literal);
    if (phase.spellingsPending && learned.length) context.onWaiting?.('value');
    values.push(...learned);
  }
  return { values, keychain };
}
