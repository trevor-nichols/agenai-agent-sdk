// ------------------------------------------------------------------------------------------------
//                substitutionCensus.ts - The census of Codex's credential sites, read from its fixture, with homes holding its plugin and store sites - Dependencies: none
// ------------------------------------------------------------------------------------------------

import './requireHomeGuard.js';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { readCodexRelease } from './codexReleases.js';

export type CensusHandling = 'learned' | 'untraced' | 'ordinary' | 'refused';
export type CensusSite = Readonly<{
  id: string; struct: string | null; path: readonly string[]; handling: CensusHandling; rule?: string; reason?: string; kind?: string;
  toml?: string; config?: unknown; env?: Readonly<Record<string, string>>; credential?: string; ordinary?: string;
  /**
   * A plugin site: its format, its files by path in the plugin (none when they cannot be read), the file holding the
   * site when not the server file, and the servers Codex's `plugin/read` named. `{{PLUGIN_ROOT}}` is the version's real path.
   */
  plugin?: 'codex' | 'agent'; files?: Readonly<Record<string, unknown>> | null; siteFile?: string; servers?: readonly string[];
  /** A store site: files under a throwaway HOME (`.codex` is CODEX_HOME), and the config.toml its configuration came from. */
  ambient?: Readonly<{ toml?: string; files: Readonly<Record<string, unknown>> }>;
  /** A site config/read masks: the provider reads each value from the config.toml of the layer `origins` names for it. */
  layer?: boolean;
  /** The releases that have the site, when not every recorded one: an older one refuses its configuration. */
  releases?: readonly string[];
}>;

/** Every place a recorded Codex release holds or names a credential in its configuration, with the provider's handling of each. */
export const CENSUS = JSON.parse(readFileSync(new URL('./nativeSubstitutionCensus.json', import.meta.url), 'utf8')) as Readonly<{
  /** The field names the provider reads credentials from, by struct or library. */
  reads: Readonly<Record<string, readonly string[]>>;
  sites: readonly CensusSite[];
}>;

/** What one release's builds hold of the census's structs (`releases/<version>/census.json`). */
export type CensusRelease = Readonly<{
  /** Each target's watched structs (`darwin-arm64`, `linux-x64`), by name, with the element counts its binary names. */
  watched: Readonly<Record<string, Readonly<Record<string, readonly number[]>>>>;
  /**
   * The literal run of field names the builds keep for each credential struct, and the names aws-config reads; a list
   * is names each build holds apart. `remote plugin marketplaces` is space-separated names.
   */
  fields: Readonly<Record<string, string | readonly string[]>>;
}>;

export const censusRelease = (release: string) => readCodexRelease<CensusRelease>(release, 'census.json');

/** Whether `release` has the site. */
export const censusSiteIn = (site: CensusSite, release: string) => site.releases === undefined || site.releases.includes(release);

/** The site's value, as Codex's `config/read` reports it, at its place in a configuration; a plugin site's lies in its plugin. */
export const placed = (site: CensusSite): Record<string, unknown> => site.plugin || site.ambient ? {}
  : site.path.reduceRight<unknown>((value, key) => ({ [key]: value }), site.config) as Record<string, unknown>;

/** Each masked site's `toml` as a user layer of its own, and config/read's `origins` naming that layer for each of its values. */
export async function userLayers(sites: readonly CensusSite[]) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-census-layers-')));
  const origins: Record<string, unknown> = {};
  for (const [index, site] of sites.filter((entry) => entry.layer).entries()) {
    const file = join(base, String(index), 'config.toml');
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, site.toml!);
    for (const name of Object.keys(site.config as object)) {
      origins[[...site.path, name].join('.')] = { name: { type: 'user', file, profile: null }, version: 'sha256:0' };
    }
  }
  return { origins, dispose: () => rm(base, { recursive: true, force: true }) };
}

/** Each plugin site as its own enabled plugin, cached where Codex installs it under a throwaway `CODEX_HOME`. */
export async function pluginCache(sites: readonly CensusSite[]) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-plugin-cache-')));
  const codexHome = join(base, '.codex');
  const plugins: Record<string, { enabled: true }> = {};
  const roots = new Map<CensusSite, string>();
  for (const [index, site] of sites.filter((entry) => entry.plugin).entries()) {
    plugins[`census${index}@census-mkt`] = { enabled: true };
    const root = join(codexHome, 'plugins', 'cache', 'census-mkt', `census${index}`, '0.1.0');
    roots.set(site, root);
    for (const [path, content] of Object.entries(site.files ?? {})) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
    }
  }
  /** `value` with the site's `{{PLUGIN_ROOT}}`, as Codex expands it. */
  const expand = (site: CensusSite, value: string) => roots.has(site) ? value.replaceAll('{{PLUGIN_ROOT}}', roots.get(site)!) : value;
  return { codexHome, config: { plugins }, expand, dispose: () => rm(base, { recursive: true, force: true }) };
}

/** A store site's throwaway HOME, its files written there and `{{HOME}}` replaced in them, its environment and its configuration. */
export async function ambientHome(site: CensusSite) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'codex-ambient-home-')));
  const fill = <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value).replaceAll('{{HOME}}', home)) as T;
  for (const [path, content] of Object.entries(site.ambient?.files ?? {})) {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), fill(typeof content === 'string' ? content : JSON.stringify(content)));
  }
  await mkdir(join(home, '.codex'), { recursive: true });
  return {
    home, codexHome: join(home, '.codex'), env: { HOME: home, CODEX_HOME: join(home, '.codex'), ...fill(site.env ?? {}) },
    config: fill(site.config ?? {}) as Record<string, unknown>, fill: (value: string) => fill(value),
    dispose: () => rm(home, { recursive: true, force: true }),
  };
}

/** Configurations combined: maps merge and lists join, so sites sharing a container keep every value. */
export function mergeConfiguration(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  for (const [key, value] of Object.entries(source)) {
    const current = target[key];
    if (Array.isArray(current) && Array.isArray(value)) target[key] = [...current, ...value];
    else if (current && typeof current === 'object' && value && typeof value === 'object') {
      mergeConfiguration(current as Record<string, unknown>, value as Record<string, unknown>);
    } else target[key] = value;
  }
  return target;
}
