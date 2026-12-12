// ------------------------------------------------------------------------------------------------
//                serverSecrets.ts - One MCP server's credentials, from its definition and from what Claude Code reported of it
// ------------------------------------------------------------------------------------------------
// Each string Claude Code expands in a server definition, by position, evaluated as Claude does against the environment it runs
// with (expansion.ts); a plugin option, whose value only Claude's report shows, read off that report where its position maps to one
// reading (configurationFiles.ts); and, without a definition, what the report holds, each header failing closed by its name.

import { CLAUDE_CODE_CREDENTIAL_SOURCES, claudeCodeCredentialSyntax } from './credentialSources.js';
import { claudeCodeUrlSecrets } from './credentialUrls.js';
import { claudeCodeCredentialEntry, claudeCodeCredentialSubstitution, type ClaudeCodeLearnedValue } from './credentialVariables.js';
import { claudeCodeReportedOptions } from './configurationFiles.js';
import { credentialOrigin, projectedCredentialFieldOrigins, type CredentialOriginSpan } from './credentialProvenance.js';
import { credentialFieldSpelling, type CredentialSpelling } from './credentialSpellings.js';
import { claudeCodeAsWritten, claudeCodeDecided, claudeCodeExpand, type ClaudeCodeExpansion } from './expansion.js';
import { nativeArray, nativeRecord, type NativeRecord } from './sdk/contracts.js';

/** A plugin option Claude Code substitutes, whose value only its report shows. */
const OPTION = /\$\{user_config\.[A-Za-z_][A-Za-z0-9_]*\}/u;

/** Each string Claude Code expands in a server definition, by position; `headers` and `env` entries are map entries. */
export interface Position { readonly at: string; readonly text: string; readonly written?: CredentialSpelling; readonly origins?: readonly CredentialOriginSpan[]; readonly map?: 'headers' | 'env'; readonly key?: string }

export function positions(definition: NativeRecord, withEnv = true): readonly Position[] {
  const found: Position[] = [];
  if (typeof definition.command === 'string') found.push({ at: 'command', text: definition.command, written: credentialFieldSpelling(definition, 'command'), origins: projectedCredentialFieldOrigins(definition, 'command') });
  const args = nativeArray(definition.args);
  args.forEach((entry, index) => {
    if (typeof entry === 'string') found.push({ at: `args.${index}`, text: entry, written: credentialFieldSpelling(args, index), origins: projectedCredentialFieldOrigins(args, index) });
  });
  if (typeof definition.url === 'string') found.push({ at: 'url', text: definition.url, written: credentialFieldSpelling(definition, 'url') });
  const headers = nativeRecord(definition.headers);
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') found.push({ at: `headers.${key}`, text: value, map: 'headers', key, written: credentialFieldSpelling(headers, key) });
  }
  if (withEnv) {
    const env = nativeRecord(definition.env);
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === 'string') found.push({ at: `env.${key}`, text: value, map: 'env', key, written: credentialFieldSpelling(env, key), origins: projectedCredentialFieldOrigins(env, key) });
    }
  }
  return found;
}

/** Toward a remote URL or header Claude Code blanks more names than toward a local process. */
export const remote = (position: Position) => position.at === 'url' || position.map === 'headers';

/**
 * One server's credentials. With its definition: every value a `${VAR}` puts where Claude Code expands it, evaluated against `env`,
 * and every plugin option Claude's report (`reported`) places, each judged by its variable's name and a map entry also by its key
 * (claudeCodeEntrySecrets), and what its URL carries, its query a map too (credentialUrls.ts); a `literal` definition (managed
 * policy's) as written. Without one, nothing says which values were substituted, so each reported header fails closed by its name.
 * A value a layer not yet read may still decide (`env` has not settled a name it consults) waits, the rest of the server's learned.
 */
export function claudeCodeServerSecrets(reported: NativeRecord | undefined, definition: NativeRecord | undefined,
  env: Readonly<Record<string, string | undefined>>, sensitive: ReadonlySet<string> = new Set(), onUntraced: () => void = () => undefined,
  awaitingReport = false, literal = false): ClaudeCodeLearnedValue[] {
  const found: ClaudeCodeLearnedValue[] = [];
  const shownAt = new Map(reported ? positions(reported, false).map((position) => [position.at, position.text]) : []);
  // The connection builder expands the static headers it receives once more on both releases.
  function connectionHeader(name: string, value: string, syntax = value, origins?: readonly CredentialOriginSpan[]): void {
    const sent = claudeCodeDecided(env, () => claudeCodeExpand(value, env, { remoteSink: true, syntax, origins }), undefined);
    if (sent && (sent.text !== value || sent.substituted.length)) found.push(...claudeCodeCredentialEntry('mcp.connection.header', name, sent.text, { substitutions: sent.substituted, syntax: sent.syntax, origins: sent.origins }));
  }
  if (!definition) {
    for (const [name, value] of Object.entries(nativeRecord(reported?.headers))) {
      found.push(...claudeCodeCredentialEntry('mcp.report.header', name, value));
      if (typeof value === 'string') connectionHeader(name, value, claudeCodeCredentialSyntax(CLAUDE_CODE_CREDENTIAL_SOURCES['mcp.report.header'].origin, value));
    }
  }
  let url = typeof reported?.url === 'string' ? reported.url : undefined;
  let urlExpansion: Pick<ClaudeCodeExpansion, 'syntax' | 'origins' | 'substituted'> | undefined;
  for (const position of definition ? positions(definition) : []) {
    const own = literal ? claudeCodeAsWritten(position.text, { written: position.written, origins: position.origins })
      : claudeCodeDecided(env, () => claudeCodeExpand(position.text, env, { remoteSink: remote(position), written: position.written, origins: position.origins }), undefined);
    if (!own) continue;
    const shown = OPTION.test(position.text) ? shownAt.get(position.at) : undefined;
    const options = shown === undefined ? undefined : claudeCodeReportedOptions(own.text, shown, own.syntax, own.origins);
    if (OPTION.test(position.text) && (!options || options.untraced) && (position.map === 'env' || reported !== undefined || !awaitingReport)) onUntraced();
    const origins = options?.origins ?? (shown === undefined || shown === own.text ? own.origins : []);
    const substituted = [...own.substituted.map((entry) => {
      if (origins === own.origins || entry.at === undefined) return entry;
      const original = credentialOrigin(own.origins, entry.at, entry.at + entry.value.length);
      const part = original && origins.find((span) => span.source === original.source && span.written === original.written && span.from === original.from);
      return { ...entry, at: part?.start };
    }), ...(options?.values ?? [])].map((entry) => (entry.option && sensitive.has(entry.name) ? { ...entry, sensitive: true as const } : entry));
    const resolved = shown ?? own.text;
    const syntax = options?.syntax ?? (resolved === own.text ? own.syntax : claudeCodeCredentialSyntax(CLAUDE_CODE_CREDENTIAL_SOURCES['mcp.report.header'].origin, resolved));
    if (position.at === 'url') {
      url = resolved;
      urlExpansion = { syntax, origins, substituted };
    }
    if (position.map) {
      found.push(...claudeCodeCredentialEntry(position.map === 'headers' ? 'mcp.header' : 'mcp.env', position.key!, resolved,
        { substitutions: substituted, syntax, origins }));
      if (position.map === 'headers') connectionHeader(position.key!, resolved, syntax, origins);
    } else for (const entry of substituted) {
      found.push(...claudeCodeCredentialSubstitution('mcp.commandOrArg', entry, { text: resolved, origins }));
    }
  }
  return url ? [...found, ...claudeCodeUrlSecrets(url, found, onUntraced, urlExpansion === undefined ? 'mcp.report.url' : 'mcp.url', urlExpansion)] : found;
}
