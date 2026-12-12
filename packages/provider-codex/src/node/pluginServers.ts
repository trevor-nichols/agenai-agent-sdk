// ------------------------------------------------------------------------------------------------
//                pluginServers.ts - The MCP servers Codex loads from enabled plugins, read where and as Codex reads them - Dependencies: none
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { parsePythonJson } from './pythonJson.js';
import { codexParseStoreJson, type CodexStoreLiterals } from './storeFields.js';

/** A server Codex starts, by the name it starts it under. */
export interface CodexPluginServer {
  readonly name: string;
  readonly server: Readonly<Record<string, unknown>>;
  /** From one of several cached versions, any of which Codex may not load: its values keep the literal rule's floor. */
  readonly unloaded?: true;
}

/** MCP servers from enabled plugins, in each format Codex loads, and whether any definition went unread. */
export interface CodexPluginServers {
  /** Codex's own server fields, as `config.toml`'s `mcp_servers` takes them. */
  readonly codex: readonly CodexPluginServer[];
  /** Agent Plugins servers, `env` as Codex expands it, and the local `env_vars` a `.codex-plugin` overlay forwards. */
  readonly agent: readonly CodexPluginServer[];
  readonly unread: boolean;
  /** The raw forms the plugins' files hold of their string values, as a tool printing them shows. */
  readonly literals?: CodexStoreLiterals;
}

const MAX_PLUGINS = 64;
const MAX_VERSION_ENTRIES = 1024;
/** Cached versions read per plugin; Codex keeps one or a few. */
const MAX_VERSIONS = 64;
const MAX_FILE_BYTES = 1024 * 1024;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const CODEX_MANIFESTS = ['.codex-plugin/plugin.json', '.claude-plugin/plugin.json', '.cursor-plugin/plugin.json'];
const AGENT_PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const AGENT_MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';
const AGENT_TRANSPORTS = new Set(['stdio', 'streamable-http']);
const SEGMENT = /^[A-Za-z0-9._~-]+$/u;
/** The marketplaces Codex caches the account's remote plugins in, which it publishes only once cached there. */
export const CODEX_REMOTE_MARKETPLACES = ['openai-curated-remote', 'created-by-me-remote', 'workspace-directory',
  'workspace-shared-with-me', 'workspace-shared-with-me-private', 'workspace-shared-with-me-unlisted'];

class Unreadable extends Error {}
/** A regular file within the size limit that is not JSON. */
class Unparsable extends Unreadable {}

export const CODEX_PLUGINS_UNREAD: CodexPluginServers = Object.freeze({ codex: [], agent: [], unread: true });
const NONE = Object.freeze({ codex: [], agent: [] });

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** `work`, ended by `signal` at once; a result that comes later is dropped, and `late` disposes of it. */
export function codexAbortable<T>(work: Promise<T>, signal: AbortSignal, late?: (value: T) => void): Promise<T> {
  if (signal.aborted) {
    void work.then(late, () => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolvePromise, reject) => {
    const onAbort = () => {
      void work.then(late, () => undefined);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => { signal.removeEventListener('abort', onAbort); if (signal.aborted) late?.(value); else resolvePromise(value); },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(signal.aborted ? signal.reason : error); },
    );
  });
}

/** A JSON file, and in `literals` the raw forms its string values are written in. */
export async function readCodexJsonFile(path: string, signal: AbortSignal, literals?: CodexStoreLiterals): Promise<unknown> {
  const text = await readCodexTextFile(path, signal);
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = literals === undefined ? JSON.parse(text) : codexParseStoreJson(text, literals);
  } catch {
    throw new Unparsable(path);
  }
  return parsed;
}

/** Google-auth uses Python's JSON dialect for its files. */
export async function readCodexPythonJsonFile(path: string, signal: AbortSignal, literals: CodexStoreLiterals = new WeakMap()): Promise<unknown> {
  const text = await readCodexTextFile(path, signal);
  if (text === undefined) return undefined;
  try {
    return parsePythonJson(text, literals);
  } catch {
    throw new Unparsable(path);
  }
}

/** The text of a regular file of at most 1 MiB, read as `readCodexJsonFile` reads it. */
export async function readCodexTextFile(path: string, signal: AbortSignal): Promise<string | undefined> {
  const bytes = await readCodexFileBytes(path, signal);
  if (bytes === undefined) return undefined;
  try {
    return UTF8.decode(bytes);
  } catch {
    throw new Unreadable(path);
  }
}

/** The bytes of a regular file of at most 1 MiB, opened without blocking; a missing file is undefined. */
export async function readCodexFileBytes(path: string, signal: AbortSignal): Promise<Buffer | undefined> {
  signal.throwIfAborted();
  let handle;
  try {
    handle = await codexAbortable(open(path, constants.O_RDONLY | constants.O_NONBLOCK), signal, (late) => { void late.close(); });
  } catch (error) {
    if (signal.aborted) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Unreadable(path);
  }
  try {
    const stat = await codexAbortable(handle.stat(), signal);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Unreadable(path);
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await codexAbortable(handle.read(buffer, 0, stat.size, 0), signal);
    return buffer.subarray(0, bytesRead);
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Unreadable(path);
  } finally {
    void handle.close().catch(() => undefined);
  }
}

const outside = (root: string, path: string) => {
  const within = relative(root, path);
  return within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within);
};

/** A path inside the plugin root by its name and, once it exists, by its real path. */
async function inside(root: string, path: string, signal: AbortSignal): Promise<string> {
  const candidate = resolve(root, path);
  if (outside(root, candidate)) throw new Unreadable(path);
  const real = await codexAbortable(realpath(candidate), signal).catch((error: unknown) => {
    if (signal.aborted) throw error;
    return undefined;
  });
  if (real !== undefined && outside(await codexAbortable(realpath(root), signal), real)) throw new Unreadable(path);
  return candidate;
}

/** `{ mcpServers: { … } }` or the bare map, by server name. */
const serverMap = (file: unknown): CodexPluginServer[] => {
  const named = record(file).mcpServers;
  return Object.entries(record(named !== undefined ? named : file)).map(([name, server]) => ({ name, server: record(server) }));
};

/**
 * A manifest's `mcpServers`: an object holds the servers; a contained `./` path names their file; any other string,
 * `null`, array, number or boolean falls back to `.mcp.json`, as Codex's `resolve_manifest_path` does.
 */
function declaredFile(declared: string): string | undefined {
  if (!declared.startsWith('./') || declared === './' || declared.includes('\\') || isAbsolute(declared)) return undefined;
  return declared.split('/').includes('..') ? undefined : declared;
}

async function codexServers(root: string, manifest: unknown, signal: AbortSignal, literals: CodexStoreLiterals): Promise<CodexPluginServer[]> {
  const declared = record(manifest).mcpServers;
  if (declared !== null && typeof declared === 'object' && !Array.isArray(declared)) return serverMap(declared);
  const file = typeof declared === 'string' ? declaredFile(declared) ?? './.mcp.json' : './.mcp.json';
  return serverMap(await readCodexJsonFile(await inside(root, file, signal), signal, literals));
}

interface PluginIdentity {
  readonly codexHome: string;
  readonly marketplace: string;
  readonly name: string;
}

/** `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` in an Agent Plugins stdio `env` value, as Codex expands them; nothing else. */
async function agentEnvironment(root: string, plugin: PluginIdentity, env: unknown, signal: AbortSignal, literals: CodexStoreLiterals): Promise<Readonly<Record<string, unknown>>> {
  const original = record(env);
  const values = Object.entries(original);
  if (!values.some(([, value]) => typeof value === 'string' && /\$\{PLUGIN_(?:ROOT|DATA)\}/u.test(value))) return original;
  const pluginRoot = await codexAbortable(realpath(root), signal);
  const digest = createHash('sha256').update(`${plugin.marketplace}\0${plugin.name}`).digest('hex');
  const pluginData = join(await codexAbortable(realpath(plugin.codexHome), signal), 'plugins', 'data', 'agent-plugins', digest);
  const expanded = Object.fromEntries(values.map(([name, value]) => [name, typeof value === 'string'
    ? value.replaceAll('${PLUGIN_ROOT}', pluginRoot).replaceAll('${PLUGIN_DATA}', pluginData) : value]));
  const raw = literals.get(original);
  if (raw !== undefined) literals.set(expanded, new Map([...raw].filter(([name]) => expanded[name] === original[name])));
  return expanded;
}

/**
 * An Agent Plugins root `plugin.json` comes first: its `mcp.json` holds the servers, and a `.codex-plugin` manifest
 * beside it only forwards `env_vars` into its stdio servers of the same name. Otherwise the first Codex-format
 * manifest holds them, and a plugin with neither has none.
 */
async function versionServers(root: string, plugin: PluginIdentity, signal: AbortSignal, literals: CodexStoreLiterals): Promise<Pick<CodexPluginServers, 'codex' | 'agent'>> {
  // A root plugin.json that does not parse is no Agent Plugins manifest; Codex goes on to its own manifests.
  const agentManifest = await readCodexJsonFile(join(root, 'plugin.json'), signal, literals).catch((error: unknown) => {
    if (signal.aborted || !(error instanceof Unparsable)) throw error;
    return undefined;
  });
  if (record(agentManifest).$schema === AGENT_PLUGIN_SCHEMA) {
    const mcp = record(await readCodexJsonFile(await inside(root, './mcp.json', signal), signal, literals));
    if (mcp.$schema !== AGENT_MCP_SCHEMA) return NONE;
    const overlayManifest = await readCodexJsonFile(join(root, CODEX_MANIFESTS[0]!), signal, literals);
    const overlay = overlayManifest === undefined ? [] : await codexServers(root, overlayManifest, signal, literals);
    const agent: CodexPluginServer[] = [];
    for (const { name, server } of serverMap(mcp)) {
      if (!AGENT_TRANSPORTS.has(String(server.type))) continue;
      if (server.type !== 'stdio') {
        agent.push({ name, server });
        continue;
      }
      const forwardedBy = overlay.find((entry) => entry.name === name)?.server.env_vars;
      agent.push({ name, server: {
        ...server, env: await agentEnvironment(root, plugin, server.env, signal, literals), ...(forwardedBy === undefined ? {} : { env_vars: forwardedBy }),
      } });
    }
    return { codex: [], agent };
  }
  for (const manifestPath of CODEX_MANIFESTS) {
    const manifest = await readCodexJsonFile(join(root, manifestPath), signal, literals);
    if (manifest !== undefined) return { codex: await codexServers(root, manifest, signal, literals), agent: [] };
  }
  return NONE;
}

/** Enabled plugin ids, as `config/read`'s `plugins` lists them. */
export function codexEnabledPlugins(config: Readonly<Record<string, unknown>>): readonly string[] {
  return Object.entries(record(config.plugins)).filter(([, plugin]) => record(plugin).enabled !== false).map(([id]) => id);
}

/**
 * Codex keeps each installed plugin at `CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>/` and loads the
 * MCP servers of the active version of every enabled one. A plugin whose definitions cannot be read leaves them
 * unread; every read ends when `signal` aborts.
 */
export async function readCodexPluginServers(codexHome: string, config: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<CodexPluginServers> {
  const enabled = codexEnabledPlugins(config);
  const servers = { codex: [] as CodexPluginServer[], agent: [] as CodexPluginServer[], literals: new WeakMap<object, Map<string, string>>() };
  let unread = enabled.length > MAX_PLUGINS;
  for (const id of enabled.slice(0, MAX_PLUGINS)) {
    const at = id.lastIndexOf('@');
    const [name, marketplace] = [id.slice(0, at), id.slice(at + 1)];
    if (at <= 0 || !SEGMENT.test(name) || !SEGMENT.test(marketplace) || name.startsWith('.') || marketplace.startsWith('.')) {
      unread = true;
      continue;
    }
    try {
      await pluginServers(codexHome, marketplace, name, servers, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      unread = true;
    }
  }
  return { ...servers, unread };
}

/** The servers of every cached version, whichever one Codex loads (D59). */
async function pluginServers(codexHome: string, marketplace: string, name: string,
  into: { codex: CodexPluginServer[]; agent: CodexPluginServer[]; literals: CodexStoreLiterals }, signal: AbortSignal): Promise<void> {
  const plugin = join(codexHome, 'plugins', 'cache', marketplace, name);
  const entries = await codexAbortable(readdir(plugin, { withFileTypes: true }), signal);
  const versions = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  if (entries.length > MAX_VERSION_ENTRIES || versions.length > MAX_VERSIONS) throw new Unreadable(plugin);
  // With more than one cached version, each may be one Codex does not load (D59).
  const mark = (servers: readonly CodexPluginServer[]) => versions.length > 1 ? servers.map((server) => ({ ...server, unloaded: true as const })) : servers;
  for (const version of versions) {
    const found = await versionServers(join(plugin, version), { codexHome, marketplace, name }, signal, into.literals);
    into.codex.push(...mark(found.codex));
    into.agent.push(...mark(found.agent));
  }
}

/**
 * Every remote plugin cached in Codex's remote marketplaces: which of them the account enables lives only in Codex's
 * memory, so each one counts, at the literal rule's floor as Codex may not load it. A marketplace or plugin the
 * provider cannot read leaves them unread.
 */
export async function readCodexRemotePluginServers(codexHome: string, signal: AbortSignal): Promise<CodexPluginServers> {
  const servers = { codex: [] as CodexPluginServer[], agent: [] as CodexPluginServer[], literals: new WeakMap<object, Map<string, string>>() };
  let unread = false;
  for (const marketplace of CODEX_REMOTE_MARKETPLACES) {
    let names: string[];
    try {
      const entries = await codexAbortable(readdir(join(codexHome, 'plugins', 'cache', marketplace), { withFileTypes: true }), signal);
      names = entries.filter((entry) => entry.isDirectory() && SEGMENT.test(entry.name) && !entry.name.startsWith('.')).map((entry) => entry.name);
    } catch (error) {
      if (signal.aborted) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unread = true;
      continue;
    }
    unread ||= names.length > MAX_PLUGINS;
    for (const name of names.slice(0, MAX_PLUGINS)) {
      try {
        await pluginServers(codexHome, marketplace, name, servers, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        unread = true;
      }
    }
  }
  const unloaded = (found: readonly CodexPluginServer[]) => found.map((server) => ({ ...server, unloaded: true as const }));
  return { codex: unloaded(servers.codex), agent: unloaded(servers.agent), unread, literals: servers.literals };
}
