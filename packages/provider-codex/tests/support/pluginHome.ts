// ------------------------------------------------------------------------------------------------
//                pluginHome.ts - A throwaway Codex home whose plugin cache holds plugins as Codex installs them - Dependencies: none
// ------------------------------------------------------------------------------------------------

import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type test from 'node:test';

export const AGENT_PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
export const AGENT_MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';

/** A plugin's files, by path, in one version `0.1.0`, or by version; `'fifo'` makes a named pipe. */
export type PluginFiles = Readonly<Record<string, unknown>>;
export type PluginVersions = Readonly<{ versions: Readonly<Record<string, PluginFiles>> }>;

/** Each plugin cached under `census-mkt` in a throwaway `CODEX_HOME`, with the `config/read` entries enabling them. */
export async function pluginHome(t: test.TestContext, plugins: Readonly<Record<string, PluginFiles | PluginVersions>>) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'codex-plugin-home-')));
  const codexHome = join(home, '.codex');
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const [name, spec] of Object.entries(plugins)) {
    const versions = 'versions' in spec && typeof spec.versions === 'object' ? (spec as PluginVersions).versions : { '0.1.0': spec as PluginFiles };
    for (const [version, files] of Object.entries(versions)) {
      for (const [path, content] of Object.entries(files)) {
        const file = join(codexHome, 'plugins', 'cache', 'census-mkt', name, version, path);
        await mkdir(dirname(file), { recursive: true });
        if (content === 'fifo') {
          if (spawnSync('mkfifo', [file]).status !== 0) throw new Error(`mkfifo failed for ${file}`);
        } else await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
      }
    }
  }
  const enabled = Object.fromEntries(Object.keys(plugins).map((name) => [`${name}@census-mkt`, { enabled: true }]));
  return { home, codexHome, config: { plugins: enabled }, root: (name: string, version = '0.1.0') => join(codexHome, 'plugins', 'cache', 'census-mkt', name, version) };
}
