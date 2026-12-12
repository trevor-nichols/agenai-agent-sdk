// ------------------------------------------------------------------------------------------------
//                pluginEntries.ts - A plugin's manifest as Claude Code loads it, its marketplace entry merged (checklist 6)
// ------------------------------------------------------------------------------------------------
// A plugin installed from a marketplace takes its manifest from its `.claude-plugin/plugin.json`, else
// from its marketplace entry, which then declares everything the plugin ships (`strict: false`); the
// entry's hooks are added either way (assigned without a plugin.json, appended beside one). Claude finds
// the entry in the manifest (`.claude-plugin/marketplace.json`) of the marketplace it installed the
// plugin from, at the location `plugins/known_marketplaces.json` records. A plugin's root does not say
// which marketplace that was, so every known marketplace's entry of the plugin's name is a candidate
// manifest of its own, and every candidate is read. `plugins/installed_plugins.json` records each install of a plugin; Claude
// loads the one it selects for its launch directory (`c$` and `w$i`, 2.1.328 bytes 299581766 and 299720280), and the provider reads
// every recorded install, whatever its project: what an install's definitions hold are credentials in Claude's own format, so
// reading one Claude does not load masks no ordinary text.

import { basename, join, resolve } from 'node:path';

import {
  CLAUDE_CODE_ABSENT, claudeCodeConfigurationRoot, claudeCodeDirectoryEntries, claudeCodeEntryKind, claudeCodeReadJson, type ClaudeCodeConfigurationPlace,
} from './configurationReads.js';
import { claudeCodeLaunchDirectory } from './projectMcpFiles.js';
import { isNativeRecord, nativeArray, nativeRecord, nativeString, type NativeRecord } from './sdk/contracts.js';

const PLUGIN_DEPTH = 4;

/** Every known marketplace's entry for the plugin `name`. */
async function entries(name: string, place: ClaudeCodeConfigurationPlace): Promise<NativeRecord[]> {
  const root = claudeCodeConfigurationRoot(place);
  if (!root) return [];
  const known = nativeRecord(await claudeCodeReadJson(join(root, 'plugins', 'known_marketplaces.json'), place));
  const locations = Object.values(known).map((entry) => nativeString(nativeRecord(entry).installLocation)).filter((location): location is string => !!location);
  const manifests = await Promise.all(locations.map((location) => claudeCodeReadJson(join(location, '.claude-plugin', 'marketplace.json'), place)));
  return manifests.flatMap((manifest) => nativeArray(manifest?.plugins).filter(isNativeRecord).filter((entry) => entry.name === name));
}

export type ClaudeCodePluginManifest = Readonly<{
  /** The plugin.json Claude loads, else each marketplace entry Claude may take it from, each a candidate of its own. */
  manifests: readonly NativeRecord[];
  /** What every candidate entry's `hooks` declares: Claude adds an entry's hooks to the plugin's own. */
  hooks: readonly unknown[];
}>;

/** The manifest Claude Code loads the plugin `name` at `path` with. */
export async function claudeCodePluginManifest(path: string, name: string | undefined, place: ClaudeCodeConfigurationPlace): Promise<ClaudeCodePluginManifest> {
  const own = await claudeCodeReadJson(join(path, '.claude-plugin', 'plugin.json'), place);
  const candidates = name ? await entries(name, place) : [];
  return { manifests: own ? [own] : candidates, hooks: candidates.flatMap((entry) => (entry.hooks === undefined ? [] : [entry.hooks].flat())) };
}

/** Each plugin install `installed_plugins.json` records, by name, at its root (relative to the launch directory). */
export async function claudeCodeInstalledPlugins(place: ClaudeCodeConfigurationPlace): Promise<readonly (readonly [string, string])[]> {
  const root = claudeCodeConfigurationRoot(place);
  if (!root) return [];
  const installed = nativeRecord(nativeRecord(await claudeCodeReadJson(join(root, 'plugins', 'installed_plugins.json'), place)).plugins);
  const cwd = await claudeCodeLaunchDirectory(place);
  const found = await Promise.all(Object.entries(installed).flatMap(([id, installs]) => nativeArray(installs).map(async (install) => {
    const path = nativeString(nativeRecord(install).installPath);
    const name = id.slice(0, id.lastIndexOf('@') > 0 ? id.lastIndexOf('@') : undefined);
    return path ? [[name, cwd === undefined ? path : resolve(cwd, path)] as const] : [];
  })));
  return found.flat();
}

/** Every plugin root under Claude Code's plugin directory (without Claude's report of which it loaded). */
async function pluginRoots(root: string, place: ClaudeCodeConfigurationPlace, depth = 0): Promise<string[]> {
  const listed = await claudeCodeDirectoryEntries(root);
  if (typeof listed === 'string' && !CLAUDE_CODE_ABSENT.has(listed)) place.onUnreadable?.();
  const entries = typeof listed === 'string' ? [] : listed;
  const here = entries.some((entry) => entry.name === '.mcp.json' || entry.name === '.claude-plugin') ? [root] : [];
  const directories = (await Promise.all(entries.map(async (entry) => ((await claudeCodeEntryKind(root, entry)) === 'directory' ? [entry] : [])))).flat();
  const below = depth < PLUGIN_DEPTH ? await Promise.all(directories.filter((entry) => entry.name !== '.claude-plugin')
    .map((entry) => pluginRoots(join(root, entry.name), place, depth + 1))) : [];
  return [...here, ...below.flat()];
}

/**
 * Every plugin root a read before Claude's init may load, by name: each under Claude Code's plugin directory (by the name its
 * manifest gives it, else its directory's), and each install Claude may select. A name may have several roots; all are read.
 */
export async function claudeCodePluginCandidates(place: ClaudeCodeConfigurationPlace): Promise<readonly (readonly [string, string])[]> {
  const root = claudeCodeConfigurationRoot(place);
  const roots = root ? await pluginRoots(join(root, 'plugins'), place) : [];
  const scanned = await Promise.all(roots.map(async (path) =>
    [nativeString((await claudeCodeReadJson(join(path, '.claude-plugin', 'plugin.json'), place))?.name) ?? basename(path), path] as const));
  const all = [...scanned, ...await claudeCodeInstalledPlugins(place)];
  return all.filter(([name, path], index) => all.findIndex((entry) => entry[0] === name && entry[1] === path) === index);
}
