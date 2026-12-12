// ------------------------------------------------------------------------------------------------
//                installedConfigRead.ts - The installed Codex's own config/read, and its own plugin install, in a throwaway home - Dependencies: pluginServers
// ------------------------------------------------------------------------------------------------

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

import { readCodexPluginServers, type CodexPluginServers } from '../../src/node/pluginServers.js';
import { installedCodexHome, spawnInstalledCodex, writeInstalledCodexConfig } from './installedCodex.js';

type Answer = { readonly id?: number; readonly result?: Record<string, unknown>; readonly error?: { readonly message?: string } };
type Request = (method: string, params: object) => Promise<Record<string, unknown>>;

const OFFLINE = 'model_provider = "offline"\n[model_providers.offline]\nname = "Offline"\nbase_url = "http://127.0.0.1:9/v1"\n';

/** The `codex` on the PATH with `toml` as its user configuration; nothing it reads lies outside the throwaway home. */
async function withInstalledCodex<T>(toml: string, use: (request: Request, paths: { home: string; work: string }) => Promise<T>,
  files: Readonly<Record<string, string>> = {}, env: Readonly<Record<string, string>> = {}): Promise<T> {
  const scope = await installedCodexHome('codex-census-');
  const { home, codexHome, work } = scope;
  await writeInstalledCodexConfig(codexHome, toml);
  for (const [path, content] of Object.entries(files)) await writeFile(join(home, path), content);
  const codex = spawnInstalledCodex(['app-server'], { home, codexHome, cwd: work, env });
  try {
    const answers = new Map<number, (answer: Answer) => void>();
    createInterface({ input: codex.stdout }).on('line', (line) => {
      const answer = JSON.parse(line) as Answer;
      if (answer.id !== undefined) answers.get(answer.id)?.(answer);
    });
    let next = 1;
    const request: Request = (method, params) => new Promise((resolve, reject) => {
      const id = next++;
      answers.set(id, (answer) => answer.error ? reject(new Error(answer.error.message)) : resolve(answer.result ?? {}));
      codex.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
    await request('initialize', { clientInfo: { name: 'census', title: 'census', version: '0.0.0' }, capabilities: { experimentalApi: true } });
    codex.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
    return await use(request, { home, work });
  } finally {
    codex.kill('SIGTERM');
    await scope.dispose();
  }
}

/**
 * The account the installed Codex reports with `auth` as its `CODEX_HOME/auth.json` (written as is when text, absent
 * when undefined) under `toml`, in an environment with `env`. Only fake values: Codex would try to refresh ChatGPT
 * tokens over the network, which the helper blackholes.
 */
export function installedAccount(auth: Readonly<Record<string, unknown>> | string | undefined, toml = '', env: Readonly<Record<string, string>> = {}): Promise<unknown> {
  return withInstalledCodex(toml, async (request) => (await request('account/read', { refreshToken: false })).account,
    auth === undefined ? {} : { '.codex/auth.json': typeof auth === 'string' ? auth : JSON.stringify(auth) }, env);
}

/** What the installed Codex reports for `toml` as its user configuration. */
export function installedConfigRead(toml: string): Promise<unknown> {
  return withInstalledCodex(toml, async (request, { work }) => (await request('config/read', { includeLayers: false, cwd: work })).config);
}

/**
 * The installed Codex installs `files` as a local plugin: the MCP server names its `plugin/read` reports, and what the
 * provider reads from the cache Codex wrote, for the plugins its `config/read` enables.
 */
export function installedPlugin(files: Readonly<Record<string, unknown>>): Promise<{ names: readonly string[]; servers: CodexPluginServers }> {
  return withInstalledCodex(OFFLINE, async (request, { home, work }) => {
    const marketplacePath = join(work, '.agents', 'plugins', 'marketplace.json');
    await mkdir(dirname(marketplacePath), { recursive: true });
    await writeFile(marketplacePath, JSON.stringify({ name: 'census-mkt', plugins: [{ name: 'censusplug', source: { source: 'local', path: './plugins/censusplug' } }] }));
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(work, 'plugins', 'censusplug', path)), { recursive: true });
      await writeFile(join(work, 'plugins', 'censusplug', path), typeof content === 'string' ? content : JSON.stringify(content));
    }
    await request('plugin/install', { marketplacePath, pluginName: 'censusplug', installAttemptId: 'census' });
    const read = await request('plugin/read', { marketplacePath, pluginName: 'censusplug' });
    const names = [...(read.plugin as { mcpServers: string[] }).mcpServers].sort();
    const { config } = await request('config/read', { includeLayers: false, cwd: work }) as { config: Record<string, unknown> };
    return { names, servers: await readCodexPluginServers(join(home, '.codex'), config, AbortSignal.timeout(10_000)) };
  });
}
