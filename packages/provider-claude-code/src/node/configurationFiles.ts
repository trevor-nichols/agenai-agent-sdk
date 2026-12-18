// ------------------------------------------------------------------------------------------------
//                configurationFiles.ts - The files Claude Code reads its configuration from, read the same way
// ------------------------------------------------------------------------------------------------
// Where an MCP server is defined, by its scope (CLAUDE_CODE_MCP_SCOPES): the project's `.mcp.json` files (projectMcpFiles.ts),
// the user and local scopes of the global config, the enterprise `managed-mcp.json`, managed policy's `managedMcpServers`
// (as written), the application's `mcpServers`, or a plugin's `.mcp.json` and every source its
// `plugin.json` names (a file, a bundle, inline, or a list of them; mcpbBundles.ts reads a bundle). A
// reference expands as Claude Code expands it (tests/configurationLoader.test.ts runs the installed
// Claude Code over the same fixtures): `${VAR}` and `${VAR:-default}` with a variable name, its value
// whenever it is set (even empty), else the default, else the reference as written; nothing else. Files
// are read asynchronously and never written. A missing file is absent; one that cannot be read or parsed
// is absent too, and leaves the read unfinished (`onUnreadable`), so its caller warns.

import { join, resolve } from 'node:path';

import {
  claudeCodeConfigurationPlaces as places, claudeCodeGlobalConfigPath, claudeCodeListDirectory, claudeCodeReadJson,
  claudeCodeRealPath, type ClaudeCodeConfigurationPlace,
} from './configurationReads.js';
import { CLAUDE_CODE_SUBSTITUTION_ORIGINS, claudeCodeCredentialSyntax } from './credentialSources.js';
import { copyCredentialFieldSpelling } from './credentialSpellings.js';
import { copyCredentialOrigins, type CredentialOriginSpan } from './credentialProvenance.js';
import { claudeCodePolicyRead } from './fileAccess.js';
import { claudeCodeIsBundle, claudeCodeReadBundle } from './mcpbBundles.js';
import { claudeCodePluginManifest } from './pluginEntries.js';
import { claudeCodeProjectServers } from './projectMcpFiles.js';
import { isNativeRecord, nativeArray, nativeRecord, type NativeRecord } from './nativeRecords.js';

export {
  claudeCodeConfigurationRoot, claudeCodeListDirectory, claudeCodeReadJson, claudeCodeReadJsonValue, claudeCodeReadText,
  type ClaudeCodeConfigurationPlace,
} from './configurationReads.js';

/** The folder an administrator's managed configuration defaults to: macOS's, every other platform's. */
export const CLAUDE_CODE_MANAGED_DEFAULTS = Object.freeze(['/Library/Application Support/ClaudeCode', '/etc/claude-code'] as const);
const MANAGED = process.platform === 'darwin' ? CLAUDE_CODE_MANAGED_DEFAULTS[0] : CLAUDE_CODE_MANAGED_DEFAULTS[1];
/** Where an administrator's managed configuration lives: the folder CLAUDE_CODE_MANAGED_SETTINGS_PATH names, else the platform's. */
export const claudeCodeManagedDirectory = (place: Pick<ClaudeCodeConfigurationPlace, 'env'>) => place.env.CLAUDE_CODE_MANAGED_SETTINGS_PATH?.trim() || MANAGED;
/** What Claude Code fills into a plugin's configuration from outside the provider's reach: an option, its data or project directory, a bundle's extraction directory. */
const REPORTED = /\$\{(?:user_config\.([A-Za-z_][A-Za-z0-9_]*)|CLAUDE_PLUGIN_DATA|CLAUDE_PROJECT_DIR|__dirname)\}/gu;

/**
 * What one reference put where Claude Code expands it: its variable's value, or (`defaulted`) the default the file writes; `option`, a
 * plugin's `${user_config.KEY}` option, which is `sensitive` when the plugin's manifest declares it so (Claude Code keeps it in the
 * platform's secure store, which the provider never reads).
 */
export type ClaudeCodeSubstitution = Readonly<{ name: string; value: string; at?: number; defaulted?: true; option?: true; sensitive?: true }>;

const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/**
 * What each plugin option (`${user_config.KEY}`) in `template` (a position the provider has already expanded, expansion.ts) put at the
 * same position of Claude Code's report (`resolved`): the one input the provider cannot know, since Claude keeps a sensitive option in
 * the platform's secure store; a plugin's data and project directories and a bundle's extraction directory are read off the report too,
 * and are never secrets. Every other character must match exactly, so the result is undefined when the provider's own expansion is not
 * Claude's; an option that text cannot place in one reading is untraced, never guessed.
 */
export function claudeCodeReportedOptions(template: string, resolved: string, syntax = template, origins: readonly CredentialOriginSpan[] = []):
  Readonly<{ values: readonly ClaudeCodeSubstitution[]; untraced: boolean; syntax: string; origins: readonly CredentialOriginSpan[] }> | undefined {
  const references = [...syntax.matchAll(REPORTED)];
  const literals: string[] = [];
  let at = 0;
  for (const reference of references) {
    literals.push(template.slice(at, reference.index));
    at = reference.index + reference[0].length;
  }
  literals.push(template.slice(at));
  const read = (gap: string) => new RegExp(`^${literals.map(literal).join(gap)}$`, 'd').exec(resolved);
  const [shortest, longest] = [read('([\\s\\S]*?)'), read('([\\s\\S]*)')];
  if (!shortest || !longest) return undefined;
  const values: ClaudeCodeSubstitution[] = [];
  let untraced = false;
  references.forEach((reference, index) => {
    const [first, last] = [shortest[index + 1]!, longest[index + 1]!];
    if (!reference[1]) return;
    if (first !== last) untraced = true;
    else if (first !== reference[0]) values.push({ name: reference[1], value: first, option: true, at: shortest.indices?.[index + 1]?.[0] });
  });
  // A reported replacement contributes raw text. An option still written verbatim keeps its configured syntax.
  const projected: CredentialOriginSpan[] = [];
  let from = 0;
  const aligned = literals.map((part, index) => {
    const reference = references[index];
    const end = reference?.index ?? template.length;
    const replacement = shortest[index + 1] ?? '';
    projected.push(...copyCredentialOrigins(origins, end - part.length, end, from));
    const at = from + part.length;
    if (replacement === reference?.[0]) projected.push(...copyCredentialOrigins(origins, end, end + replacement.length, at));
    else if (replacement) projected.push({ kind: 'variable', raw: true, start: at, end: at + replacement.length, source: replacement, from: 0 });
    from = at + replacement.length;
    return syntax.slice(end - part.length, end) + (replacement === reference?.[0] ? replacement : claudeCodeCredentialSyntax(CLAUDE_CODE_SUBSTITUTION_ORIGINS.plugin, replacement));
  }).join('');
  return { values, untraced, syntax: aligned, origins: projected };
}

/** The local scope's entry, under the directory as given or as resolved. */
async function localScope(global: NativeRecord | undefined, cwd: string): Promise<NativeRecord> {
  const projects = nativeRecord(global?.projects);
  if (isNativeRecord(projects[cwd])) return projects[cwd];
  const resolved = await claudeCodeRealPath(cwd) ?? cwd;
  return nativeRecord(projects[resolved]);
}

type PluginCandidate = Readonly<{ manifest?: NativeRecord; servers: NativeRecord; options: ReadonlyMap<string, ReadonlySet<string>> }>;
type PluginServers = Readonly<{ candidates: readonly PluginCandidate[]; untraced: boolean }>;
type PluginSource = Readonly<{ servers: NativeRecord; options?: ReadonlySet<string>; untraced?: boolean }>;

/**
 * A plugin's MCP servers, as Claude Code merges them (`w4t`), for each manifest it may load the plugin with (pluginEntries.ts): its
 * `.mcp.json`, then each source the manifest's `mcpServers` names (a file beside it, a bundle, an object of servers, or a list of
 * any of them), a later one winning a shared name. A bundle's server keeps the options its own manifest declares sensitive; one at
 * a URL, or one the provider cannot read, is untraced.
 */
async function pluginServers(path: string, place: ClaudeCodeConfigurationPlace, name?: string): Promise<PluginServers> {
  const file = async (name: string): Promise<PluginSource> => {
    const read = await claudeCodeReadJson(join(path, name), place);
    return { servers: nativeRecord(read?.mcpServers || read) };
  };
  const own = await file('.mcp.json');
  const { manifests } = await claudeCodePluginManifest(path, name, place);
  let untraced = false;
  const candidates = await Promise.all((manifests.length > 0 ? manifests : [undefined]).map(async (manifest): Promise<PluginCandidate> => {
    const parts = [own, ...await Promise.all([manifest?.mcpServers || []].flat().map(async (source): Promise<PluginSource> => {
      if (typeof source !== 'string') return { servers: nativeRecord(source) };
      if (!claudeCodeIsBundle(source)) return file(source);
      const read = await claudeCodeReadBundle(path, source, place);
      return read.server ? { servers: { [read.server.name]: read.server.definition }, options: read.server.sensitive } : { servers: {}, untraced: read.untraced };
    }))];
    const options = new Map<string, ReadonlySet<string>>();
    for (const part of parts) {
      untraced ||= part.untraced === true;
      for (const name of Object.keys(part.servers)) {
        if (part.options) options.set(name, part.options);
        else options.delete(name);
      }
    }
    return { ...(manifest ? { manifest } : {}), servers: Object.assign({}, ...parts.map((part) => part.servers)) as NativeRecord, options };
  }));
  return { candidates, untraced };
}

/** Whether a plugin names an MCP source the provider cannot read (a bundle at a URL, or one it cannot read as Claude would). */
export const claudeCodePluginServersUntraced = async (path: string, place: ClaudeCodeConfigurationPlace, name: string) => (await pluginServers(path, place, name)).untraced;

/** The options a manifest declares `sensitive`, at its top level and in its channels. */
function declaredSensitive(manifest: NativeRecord | undefined): ReadonlySet<string> {
  const declared = [manifest?.userConfig, ...(Array.isArray(manifest?.channels) ? manifest.channels.map((channel) => nativeRecord(channel).userConfig) : [])];
  return new Set(declared.flatMap((options) => Object.entries(nativeRecord(options)).flatMap(([key, option]) => (nativeRecord(option).sensitive === true ? [key] : []))));
}

/** The options any manifest Claude may load the plugin with declares `sensitive`. */
async function sensitiveOptions(path: string, place: ClaudeCodeConfigurationPlace, name?: string): Promise<ReadonlySet<string>> {
  const { manifests } = await claudeCodePluginManifest(path, name, place);
  return new Set(manifests.flatMap((manifest) => [...declaredSensitive(manifest)]));
}

/**
 * A server's definition, with what its expansion adds (a plugin's root), the sensitive options of its plugin and its bundle, and
 * whether Claude Code reads it as written (`literal`, managed policy's servers).
 */
export type ClaudeCodeServerDefinition = Readonly<{ definition: NativeRecord; env: Readonly<Record<string, string>>; sensitive?: ReadonlySet<string>; literal?: true }>;

/** Claude Code's configuration scopes in both releases (tests/mcpLoaders.test.ts pins them), and where the provider reads each. */
export const CLAUDE_CODE_MCP_SCOPES = Object.freeze({
  user: 'the global config\'s mcpServers',
  local: 'the global config\'s projects[cwd].mcpServers',
  project: 'every ancestor directory\'s .mcp.json (projectMcpFiles.ts)',
  enterprise: 'managed-mcp.json in the managed directory',
  managed: 'managed policy\'s managedMcpServers, as written (expandVars: !1)',
  dynamic: 'the application\'s mcpServers, which the SDK passes as --mcp-config',
  agent: 'an agent\'s frontmatter, reported untraced',
  claudeai: 'claude.ai connectors, which authenticate with the claude.ai sign-in and store no client secret',
});

/**
 * Managed policy's servers (`managedMcpServers`) in the effective settings Claude reports, then in the policy documents the provider
 * reads, the one that wins first.
 */
export async function claudeCodeManagedServers(place: ClaudeCodeConfigurationPlace, effective?: NativeRecord): Promise<readonly (readonly [string, NativeRecord])[]> {
  const policy = (await claudeCodeSettingsFiles(place)).filter(({ source }) => source === 'managed').map(({ document }) => document);
  return [...effective ? [effective] : [], ...policy.reverse()].flatMap((document) => Object.entries(nativeRecord(document.managedMcpServers))
    .flatMap(([name, definition]) => (isNativeRecord(definition) ? [[name, definition] as const] : [])));
}

/**
 * A plugin root's servers, every candidate manifest's, each named as Claude Code names it, with its root and the options its own
 * manifest and bundle declare sensitive (another candidate's declarations are not its own).
 */
async function pluginDefinitions(plugin: string, root: string, place: ClaudeCodeConfigurationPlace) {
  const read = await pluginServers(root, place, plugin);
  return read.candidates.flatMap((candidate) => {
    const declared = declaredSensitive(candidate.manifest);
    return Object.entries(candidate.servers).flatMap(([name, definition]) => (isNativeRecord(definition) ? [{ name: `plugin:${plugin}:${name}`,
      source: 'plugin', found: { definition, env: { CLAUDE_PLUGIN_ROOT: root }, sensitive: new Set([...declared, ...candidate.options.get(name) ?? []]) } }] : []));
  });
}

/** One server of Claude Code's loaders, before its report: its name, scope or source, and its definition. */
export type ClaudeCodeInventoryServer = Readonly<{ name: string; scope?: string; source?: string; found: ClaudeCodeServerDefinition }>;

/**
 * Every server Claude Code's loaders may load (CLAUDE_CODE_MCP_SCOPES), each with its definition, every candidate where a scope may
 * have several of one name (managed policy's sources, the project's files, a plugin's installs and manifests), the one Claude loads
 * first first; agents and claude.ai carry none.
 */
export async function claudeCodeConfiguredServers(place: ClaudeCodeConfigurationPlace, effective?: NativeRecord): Promise<readonly ClaudeCodeInventoryServer[]> {
  const scoped = (servers: Iterable<readonly [string, unknown]>, scope: string, literal = false) => [...servers]
    .flatMap(([name, definition]) => (isNativeRecord(definition) ? [{ name, scope, found: { definition, env: {}, ...literal ? { literal: true as const } : {} } }] : []));
  const config = await claudeCodeGlobalConfig(place);
  const plugins = await Promise.all([...place.plugins ?? []].map(([plugin, root]) => pluginDefinitions(plugin, root, place)));
  return [
    ...scoped(Object.entries(nativeRecord(config?.mcpServers)), 'user'),
    ...scoped(Object.entries(place.cwd ? nativeRecord((await localScope(config, place.cwd)).mcpServers) : {}), 'local'),
    ...scoped(await claudeCodeProjectServers(place), 'project'),
    ...scoped(Object.entries(nativeRecord((await claudeCodeReadJson(join(claudeCodeManagedDirectory(place), 'managed-mcp.json'), place))?.mcpServers)), 'enterprise'),
    ...scoped(await claudeCodeManagedServers(place, effective), 'managed', true),
    ...scoped(Object.entries(nativeRecord(place.dynamic)), 'dynamic'),
    ...plugins.flat(),
  ];
}

/** Where a reported server may be defined among the loaders' (claudeCodeConfiguredServers), the one Claude loads first first; none without a file. */
export function claudeCodeServerDefinitions(inventory: readonly ClaudeCodeInventoryServer[],
  server: Readonly<{ name: string; scope?: string; source?: string }>): readonly ClaudeCodeServerDefinition[] {
  const scope = server.scope ?? server.source;
  return inventory.filter((entry) => entry.name === server.name && (server.source === 'plugin' ? entry.source === 'plugin' : entry.scope === scope))
    .map((entry) => entry.found);
}

/** One result of a settings read. An absent document replaces the previous contents of that source. */
export type ClaudeCodeSettingsFile = Readonly<{
  source: 'userSettings' | 'projectSettings' | 'localSettings' | 'managed';
  origin?: 'machine' | 'remote';
  document: NativeRecord | undefined;
}>;

/** The base, directory membership and each named drop-in arrive independently. A pass owns one identity. */
export type ClaudeCodeSettingsObservation = ClaudeCodeSettingsFile | Readonly<{ scan: symbol } & (
  { base: NativeRecord | undefined } | { names: ReadonlySet<string> } | { name: string; fields: NativeRecord; last: boolean }
)>;

export function claudeCodeSettingsKey(file: ClaudeCodeSettingsObservation): string {
  if ('source' in file) return file.origin ?? file.source;
  if ('name' in file) return `drop-in/${file.name}`;
  return 'names' in file ? 'drop-ins' : 'machine';
}

/** Apply only the current directory's members, in filename order. A deadline may fill pending
 * files from an earlier pass. Otherwise only a complete scan can establish a machine warning. */
export function claudeCodeObservedSettings(files: readonly ClaudeCodeSettingsObservation[], fallback: boolean): ClaudeCodeSettingsFile[] {
  const sources = files.filter((file): file is ClaudeCodeSettingsFile => 'source' in file);
  const base = files.find((file) => 'base' in file);
  const directory = files.find((file) => 'names' in file);
  if (!base && !directory) return sources;
  if (!fallback && (!base || !directory || base.scan !== directory.scan)) return sources;
  const entries = new Map(files.filter((file) => 'name' in file).map((file) => [file.name, file]));
  const overrides: Record<string, unknown> = {};
  for (const name of directory?.names ?? []) {
    const entry = entries.get(name);
    if (!fallback && entry?.scan !== directory?.scan) return sources;
    if (entry) Object.assign(overrides, entry.fields);
  }
  const document = Object.keys(overrides).length ? { ...base?.base, ...overrides } : base?.base;
  sources.push({ source: 'managed', origin: 'machine', document });
  return sources;
}

// One slow file must not serialize the directory. Two readers let the other files progress
// without opening a handle per entry. Only keep the two header fields, never MCP or env layers.
async function machineHeaderOverrides(place: ClaudeCodeConfigurationPlace, scan: symbol, observe: (file: ClaudeCodeSettingsObservation) => void) {
  const directory = join(claudeCodeManagedDirectory(place), 'managed-settings.d');
  const entries = await claudeCodeListDirectory(directory, place, (entry) =>
    (entry.isFile() || entry.isSymbolicLink()) && !entry.name.startsWith('.') && entry.name.endsWith('.json'));
  const names = new Set([...entries].sort());
  observe({ scan, names });
  const pending = names.values();
  let remaining = names.size;
  async function readNext() {
    for (const name of pending) {
      const settings = await claudeCodeReadJson(join(directory, name), place);
      const fields: Record<string, string> = {};
      for (const key of ['customHeadersHelper', 'forceLoginGatewayUrl']) {
        if (typeof settings?.[key] === 'string') fields[key] = settings[key];
      }
      remaining -= 1;
      observe({ scan, name, fields, last: remaining === 0 });
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, names.size) }, readNext));
}

/** Ordinary settings feed credential and MCP reads immediately. Only header policy needs the drop-ins. */
export function claudeCodeSettingsRead(place: ClaudeCodeConfigurationPlace, observe?: (file: ClaudeCodeSettingsObservation) => void,
  scanHeaders = true) {
  if (!observe) return { documents: claudeCodeSettingsFiles(place) };
  const scan = Symbol();
  const documents = claudeCodeSettingsFiles(place, (file) => {
    observe(file.origin === 'machine' ? { scan, base: file.document } : file);
  });
  if (!scanHeaders) return { documents };
  // Keep drop-in bytes out of the credential record and cache. Their errors only matter
  // if the native sources still require file evidence once the reply settles.
  let complete = true;
  const policy = { env: place.env, onUnreadable: () => { complete = false; } };
  const headers = claudeCodePolicyRead(() => machineHeaderOverrides(policy, scan, observe)).then(() => complete);
  return { documents, headers };
}

/**
 * Every settings file Claude Code may read, lowest precedence first: user, project, local, then policy, which wins (without its report
 * of which sources it enabled). Each names the file it is (`identity`): from the home directory, the project's settings file is the
 * user's.
 */
export async function claudeCodeSettingsFiles(place: ClaudeCodeConfigurationPlace, observe?: (file: ClaudeCodeSettingsFile) => void) {
  const { root } = places(place);
  // A remote settings override file (CLAUDE_CODE_REMOTE_SETTINGS_PATH) stands in for the settings Claude would fetch.
  const paths = [
    ['userSettings', root && join(root, 'settings.json')],
    ['projectSettings', place.cwd && join(place.cwd, '.claude', 'settings.json')],
    ['localSettings', place.cwd && join(place.cwd, '.claude', 'settings.local.json')],
    ['managed', join(claudeCodeManagedDirectory(place), 'managed-settings.json'), 'machine'],
    ['managed', place.env.CLAUDE_CODE_REMOTE_SETTINGS_PATH?.trim(), 'remote'],
  ] as const;
  const files = await Promise.all(paths.map(async ([source, path, origin]) => {
    if (!path) return undefined;
    let identity = resolve(path);
    const document = await claudeCodeReadJson(path, place, (found) => { identity = found; });
    observe?.({ source, origin, document });
    return document && { source, path, document, identity, origin };
  }));
  return files.filter((file) => !!file);
}

export function claudeCodeStringFields(value: unknown): Record<string, string> {
  const source = nativeRecord(value);
  const fields = Object.fromEntries(Object.entries(source).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  for (const key of Object.keys(fields)) copyCredentialFieldSpelling(source, fields, key);
  return fields;
}

/**
 * The global config Claude Code selects (configurationReads.ts: its legacy `.config.json`, else `.claude.json` under CLAUDE_CONFIG_DIR
 * or the home): the one document its legacy `env`, which Claude applies beneath its settings sources', its user and local MCP servers
 * and its `primaryApiKey` are read from.
 */
export async function claudeCodeGlobalConfig(place: ClaudeCodeConfigurationPlace): Promise<NativeRecord | undefined> {
  const global = await claudeCodeGlobalConfigPath(place);
  return global ? await claudeCodeReadJson(global, place) : undefined;
}

/** Without Claude's report: every settings file's `hooks`, and every name any of them lists in `httpHookAllowedEnvVars`. */
export function claudeCodeSettingsHooks(files: readonly NativeRecord[]): Readonly<{ hooks: readonly unknown[]; allowed: readonly string[] }> {
  return { hooks: files.map((file) => file.hooks), allowed: files.flatMap((file) => nativeArray(file.httpHookAllowedEnvVars))
    .filter((name): name is string => typeof name === 'string') };
}

/** The options the manifest Claude loads the plugin `name` with declares `sensitive`. */
export const claudeCodeSensitiveOptions = (path: string, place: ClaudeCodeConfigurationPlace, name: string) => sensitiveOptions(path, place, name);
