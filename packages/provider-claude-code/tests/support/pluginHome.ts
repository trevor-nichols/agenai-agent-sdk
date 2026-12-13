// ------------------------------------------------------------------------------------------------
//                pluginHome.ts - A Claude home whose plugin directory is laid out as Claude Code writes it, at any scale
// ------------------------------------------------------------------------------------------------
// The files tests/support/releases/2.1.332/ambient-trace.json shows Claude Code keeping under `plugins/`: known_marketplaces.json,
// each marketplace's clone under marketplaces/<name> (its .claude-plugin/marketplace.json, its plugins' own folders), the installs
// installed_plugins.json records under cache/<marketplace>/<plugin>/<version>, and Claude's plugin directory listing
// (plugin-directory-cache-v2.json, the one large file, in its recorded shape) with flagged-plugins.json beside it. Text carries JSON
// escapes, as real descriptions do, so every document takes the spelling reader's whole path. Fake values only.

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type PluginHomeShape = Readonly<{
  marketplaces: number;
  /** Plugins with a folder of their own in each marketplace's clone (a plugin root each). */
  plugins: number;
  /** Entries in each marketplace.json beyond its own plugins (plugins hosted elsewhere). */
  listed: number;
  /** Installs installed_plugins.json records, each a copy under plugins/cache. */
  installs: number;
  /** plugin-directory-cache-v2.json's size in bytes (0: none). */
  directoryBytes: number;
}>;

export type PluginHome = Readonly<{
  /** Every JSON document written, by path, as written. */
  documents: ReadonlyMap<string, string>;
  directoryCache: string;
}>;

const words = (seed: number, count: number) => Array.from({ length: count }, (_, index) => `word${(seed * 31 + index * 7) % 997}`).join(' ');

async function put(documents: Map<string, string> | undefined, path: string, value: unknown): Promise<void> {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  if (typeof value !== 'string') documents?.set(path, text);
}

/** One plugin's folder (`seed` makes each document its own): its manifest, a server for every other one, a hook for every third. */
async function plugin(documents: Map<string, string>, root: string, name: string, seed: number): Promise<void> {
  await put(documents, join(root, '.claude-plugin', 'plugin.json'), { name, version: '1.0.0', description: `${words(seed, 12)}\n"${name}" ${seed}` });
  if (seed % 2 === 0) {
    await put(documents, join(root, '.mcp.json'), { mcpServers: { [`${name}-svc`]: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js', `--seed=${seed}`] } } });
  }
  if (seed % 3 === 0) {
    await put(documents, join(root, 'hooks', 'hooks.json'), { hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command',
      command: `\${CLAUDE_PLUGIN_ROOT}/hooks/format.sh ${name} ${seed}` }] }] } });
  }
  await put(undefined, join(root, 'commands', `${name}.md`), `---\ndescription: ${words(seed, 6)}\n---\n\n${words(seed, 40)}\n`);
}

/** Writes the plugin directory into the Claude home at `home` (HOME, no CLAUDE_CONFIG_DIR). */
export async function writePluginHome(home: string, shape: PluginHomeShape): Promise<PluginHome> {
  const documents = new Map<string, string>();
  const plugins = join(home, '.claude', 'plugins');
  const known: Record<string, unknown> = {};
  const installed: Record<string, unknown[]> = {};
  for (let m = 0; m < shape.marketplaces; m += 1) {
    const market = `market${m}`;
    const location = join(plugins, 'marketplaces', market);
    known[market] = { source: { source: 'github', repo: `example/${market}` }, installLocation: location, lastUpdated: '2026-12-11T09:00:00.000Z' };
    const entries = Array.from({ length: shape.plugins + shape.listed }, (_, index) => ({ name: `${market}-plugin-${index}`,
      description: `${words(index, 18)}\nSecond line with "quotes".`, version: '1.0.0', author: { name: `Author ${index}` },
      source: index < shape.plugins ? `./plugins/${market}-plugin-${index}` : { source: 'url', url: `https://example.invalid/${market}/${index}.git` } }));
    await put(documents, join(location, '.claude-plugin', 'marketplace.json'), { name: market, owner: { name: 'Example' }, plugins: entries });
    for (let index = 0; index < shape.plugins; index += 1) await plugin(documents, join(location, 'plugins', `${market}-plugin-${index}`), `${market}-plugin-${index}`, index);
  }
  for (let index = 0; index < shape.installs; index += 1) {
    const market = `market${index % shape.marketplaces}`;
    const name = `${market}-plugin-${Math.floor(index / shape.marketplaces)}`;
    const installPath = join(plugins, 'cache', market, name, '1.0.0');
    await plugin(documents, installPath, name, 1_000 + index);
    installed[`${name}@${market}`] = [{ scope: 'user', installPath, version: '1.0.0', installedAt: '2026-11-01T00:00:00.000Z' }];
  }
  await put(documents, join(plugins, 'known_marketplaces.json'), known);
  await put(documents, join(plugins, 'installed_plugins.json'), { version: 2, plugins: installed });
  await put(documents, join(plugins, 'flagged-plugins.json'), { flagged: [] });
  const directoryCache = join(plugins, 'plugin-directory-cache-v2.json');
  if (shape.directoryBytes > 0) {
    // As Claude Code 2.1.328 writes it: `schemaVersion` 2 and its listings, each a plugin's name, summary, release, publisher and
    // the repository (and folder) it is installed from at a pinned commit.
    const listings: unknown[] = [];
    for (let index = 0, size = 0; size < shape.directoryBytes; index += 1) {
      const listing = { id: `listing-${index}`, name: `listed-${index}`, summary: words(index, 12), description: `${words(index, 60)}\n"quoted"`,
        release: { version: `1.${index % 9}.0` }, publisher: { name: `Publisher ${index % 40}` }, links: { documentation: `https://example.invalid/docs/${index}` },
        source: { repository: { url: `https://example.invalid/publisher-${index % 40}/plugins.git`, path: `plugins/listed-${index}`,
          commit: `${index}`.padStart(40, '0') } } };
      listings.push(listing);
      size += JSON.stringify(listing).length;
    }
    await put(documents, directoryCache, { schemaVersion: 2, fetchedAt: '2026-12-12T00:00:00.000Z', listings });
  }
  return { documents, directoryCache };
}
