import { OPENCODE_CONFIGURATION_DEPTH as DEPTH_MAX,
  type OpenCodeConfigurationJson as Json } from './configurationDocuments.js';
import { OPENCODE_MIXED_MAPS, openCodeWrittenStrings, type OpenCodeMixedMap, type OpenCodeReferencePosition,
  type OpenCodeSubstitution } from './configurationWalk.js';
import { openCodeSettingCredentialPosition } from './settingCredentials.js';
import { openCodeAuthorizationHeader, openCodeAuthorizationScheme, openCodeCredentialNamed, openCodeLocationName, openCodeNameClass,
  openCodeSchemeToken, openCodeSecretHeader } from './credentialNames.js';
import { openCodeConfigurationPathKey, openCodeMcpFieldPosition, openCodeProviderEntries,
  OPENCODE_MCP_SECRET_FIELDS, type OpenCodeFieldPosition } from './configurationFieldMapping.js';

export const record = (value: unknown): Json | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
export const records = (values: readonly unknown[]): readonly Json[] => values.flatMap((value) => {
  const found = record(value);
  return found ? [found] : [];
});
export const strings = (value: unknown): readonly string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

/**
 * Whether a variable OpenCode designates for signing in holds a secret (an API key, a token, a password or passphrase,
 * a private key, a client secret), which the instance protects; configuration it also lists (`CLOUDFLARE_GATEWAY_ID`, a
 * slug such as `dev`) is ordinary text, which masking would alter everywhere.
 */
export const openCodeSecretVariable = (name: string): boolean => openCodeNameClass(name) !== 'configuration';

/** The provider records of a document: `providers` in OpenCode 2, `provider` in the 1.x form it still reads. */
export const providersOf = (document: Json) => records(openCodeProviderEntries(document).map(({ value }) => value));

/**
 * OpenCode's credential fields, which hold nothing else: those its own provider loaders read in a provider's, model's
 * or variant's settings (`settingCredentials.ts`), and an MCP server's OAuth client secret (`mcp-servers.md`).
 */
function credentialField(path: readonly (string | number)[]): boolean {
  if (path[0] === 'mcp') {
    const oauth = path.length === 5 && path[1] === 'servers' ? 3 : 2;
    return path.length === oauth + 2 && path[oauth] === 'oauth'
      && OPENCODE_MCP_SECRET_FIELDS.some((name) => path[oauth + 1] === name);
  }
  return openCodeSettingCredentialPosition(path);
}
/** Whether a header, query parameter or MCP environment entry's name says it holds a credential. */
export const credentialEntry = (kind: MixedMap['kind'], name: string) => (kind === 'environment' ? openCodeNameClass(name) === 'credential' : openCodeCredentialNamed(name));

type MixedMap = Readonly<{ kind: OpenCodeMixedMap; entries: Json; path: readonly (string | number)[] }>;

/**
 * Maps that hold credentials beside ordinary values: request headers and query parameters (`queryParams`) wherever
 * OpenCode reads them, and the environment maps of local MCP servers, LSP servers and formatters. Reports how many
 * values lie too deep to walk.
 */
export function mixedMaps(document: Json): Readonly<{ maps: readonly MixedMap[]; skipped: number }> {
  const maps: MixedMap[] = [];
  for (const prefix of [['mcp'], ['mcp', 'servers']]) {
    const servers = prefix.length === 1 ? record(document.mcp) : record(record(document.mcp)?.servers);
    for (const [name, server] of Object.entries(servers ?? {})) {
      const entries = record(record(server)?.environment);
      if (entries) maps.push({ kind: 'environment', entries, path: [...prefix, name, 'environment'] });
    }
  }
  for (const [section, key] of [['lsp', 'env'], ['formatter', 'environment']] as const) {
    for (const [name, command] of Object.entries(record(document[section]) ?? {})) {
      const entries = record(record(command)?.[key]);
      if (entries) maps.push({ kind: 'environment', entries, path: [section, name, key] });
    }
  }
  let skipped = 0;
  const walk = (value: unknown, path: readonly (string | number)[], depth: number) => {
    if (value === null || typeof value !== 'object') return;
    if (depth > DEPTH_MAX) {
      skipped += 1;
      return;
    }
    for (const [key, entry] of Object.entries(value)) {
      const position = [...path, Array.isArray(value) ? Number(key) : key];
      const kind = key === 'headers' || key === 'queryParams' ? OPENCODE_MIXED_MAPS[key] : undefined;
      const map = kind ? record(entry) : undefined;
      if (kind && map) maps.push({ kind, path: position, entries: map });
      else walk(entry, position, depth + 1);
    }
  };
  walk(document, [], 0);
  return { maps, skipped };
}

/** Fields OpenCode reads as prose, where a `{file:…}` names a prompt or instructions rather than a credential. */
const PROSE_POSITIONS = new Set(['prompt', 'instructions', 'template', 'description']);
const basename = (path: string) => path.split(/[\\/]/u).pop() ?? '';

/**
 * Whether what OpenCode substituted for a reference is a credential, and whether at any length. In a documented
 * credential field, always, at any length. In a header map, as the header's name says. In an `environment` or `env`
 * map, unless both the entry's key and the reference's name (its variable, or its file's name) name configuration: a
 * credential name on either side is one, and an unclassified one fails closed. In a map key, as the reference's name
 * says. Elsewhere, a `{file:…}` unless it sits in a prose field and no name says credential, and a `{env:…}` as its
 * variable's name says.
 */
export function classify(position: OpenCodeReferencePosition, substitution: OpenCodeSubstitution): Readonly<{ secret: boolean; anyLength: boolean }> {
  if (credentialField(position.path)) return { secret: position.site !== 'key', anyLength: position.site !== 'key' };
  const name = substitution.kind === 'env' ? substitution.name : basename(substitution.name);
  const kind = substitution.kind === 'env' ? 'environment' : 'field';
  const verdict = (secret: boolean) => ({ secret, anyLength: false });
  if (position.map && position.map.kind !== 'environment') {
    const entry = position.map.entry;
    // A file substitution supplies contents. A literal or environment binding in the same entry can just name a file.
    const contents = substitution.kind === 'file' && openCodeLocationName(entry) && openCodeNameClass(name, 'field') !== 'configuration';
    return verdict(openCodeSecretHeader(entry) || contents);
  }
  if (position.map) return verdict(!(openCodeNameClass(position.map.entry) === 'configuration' && openCodeNameClass(name, kind) === 'configuration'));
  if (position.site === 'key') return verdict(openCodeNameClass(name, kind) !== 'configuration');
  if (substitution.kind === 'file') {
    return verdict(openCodeNameClass(position.key, 'field') === 'credential' || openCodeNameClass(name, 'field') === 'credential' || !PROSE_POSITIONS.has(position.key));
  }
  return verdict(openCodeSecretVariable(substitution.name));
}

/**
 * Whether a reference supplies its entry's scheme word: written first, before a token, its value, trimmed, one word the
 * entry's scheme branch reads as one, and its own name not credential-named (`{env:KEY_ID} {env:KEY_SECRET}` learns both;
 * `{env:KEY_PATH}`, a location, supplies a scheme word).
 */
export function schemeWord(template: string | undefined, position: OpenCodeReferencePosition, substitution: OpenCodeSubstitution): boolean {
  const word = substitution.value.trim();
  if (!position.map || position.site === 'key' || !word || /\s/u.test(word)) return false;
  if (openCodeNameClass(substitution.kind === 'env' ? substitution.name : basename(substitution.name), substitution.kind === 'env' ? 'environment' : 'field') === 'credential') return false;
  const [written, { kind, entry }] = [`{${substitution.kind}:${substitution.name}}`, position.map];
  // Under `Authorization`, only a word that is a scheme there (`openCodeAuthorizationScheme`): a longer one is learned.
  return startsWithSchemeReference(template, written)
    && openCodeSchemeToken(entry, `${word} ${'x'.repeat(16)}`, credentialEntry(kind, entry), kind === 'headers') !== undefined
    && (kind !== 'headers' || !openCodeAuthorizationHeader(entry) || openCodeAuthorizationScheme(word));
}

function startsWithSchemeReference(template: string | undefined, reference: string): boolean {
  const text = template?.trimStart();
  return text !== undefined && text.startsWith(reference) && /^\s+\S/u.test(text.slice(reference.length));
}

export function openCodeSelectedPositions(document: Json | undefined): OpenCodeFieldPosition {
  const providers = new Set(openCodeProviderEntries(document).map(({ section, name }) => openCodeConfigurationPathKey([section, name])));
  const mcp = openCodeMcpFieldPosition(document);
  return (path) => {
    if ((path[0] === 'providers' || path[0] === 'provider') && !providers.has(openCodeConfigurationPathKey(path.slice(0, 2)))) return undefined;
    if (path[0] === 'mcp' && mcp(path) === undefined) return undefined;
    return openCodeConfigurationPathKey(path);
  };
}

export function credentialPositions(document: Json | undefined, positionOf: OpenCodeFieldPosition = openCodeSelectedPositions(document)) {
  const fields = new Map<string, string>();
  const urls = new Map<string, string>();
  const templates = new Map<string, string>();
  if (document) openCodeWrittenStrings(document, (value, position) => {
    if (position.site === 'key') return;
    const key = positionOf(position.path);
    if (key === undefined) return;
    templates.set(key, value);
    const { path } = position;
    if (credentialField(path)) fields.set(key, value);
    const [section] = path;
    const last = path.at(-1);
    const mcpUrl = section === 'mcp' && last === 'url' && (path.length === 3 || (path[1] === 'servers' && path.length === 4));
    const baseUrl = last === 'baseURL' && credentialField([...path.slice(0, -1), 'apiKey']);
    if (mcpUrl || baseUrl) urls.set(key, value);
  });
  return { fields, templates, urls };
}
