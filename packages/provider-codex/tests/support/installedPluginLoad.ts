// ------------------------------------------------------------------------------------------------
//                installedPluginLoad.ts - What the installed Codex loads from a plugin cache, and what the provider reads there - Dependencies: credentials, pluginServers
// ------------------------------------------------------------------------------------------------

import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

import { createCodexCredentialSet } from '../../src/node/credentials.js';
import { readCodexPluginServers } from '../../src/node/pluginServers.js';
import { installedCodexHome, installedCodexListener, spawnInstalledCodex, writeInstalledCodexConfig } from './installedCodex.js';

/** A stdio MCP server that records its environment and answers `initialize` and `tools/list`. */
const DUMPER = (dumps: string) => `const fs = require('fs');
fs.writeFileSync(require('path').join(${JSON.stringify(dumps)}, 'dump-' + process.pid), JSON.stringify(process.env));
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let index; (index = buffer.indexOf('\\n')) >= 0;) {
    const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.id === undefined) continue;
    const result = message.method === 'initialize' ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'census', version: '0.0.0' } } : message.method === 'tools/list' ? { tools: [] } : {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
  }
});`;

export interface InstalledPluginLoad {
  /** The servers Codex's `mcpServerStatus/list` names. */
  readonly loaded: readonly string[];
  /** Every header value and stdio environment value Codex sent its servers. */
  readonly sent: readonly string[];
  /** The servers the provider read, by name, and whether `value` is one the provider learned. */
  readonly read: readonly string[];
  readonly learned: (value: string) => boolean;
  /** The plugin's cached version directory, by its real path. */
  readonly root: (version: string) => string;
}

/**
 * `cache` as `censusplug@census-mkt`'s cache, by `<version>/<path>`; `{{URL:name}}` is a local listener and
 * `{{SERVER}}` a stdio server that records its environment, with `toml` ahead of the plugin's entry in `config.toml`.
 * The installed Codex runs offline in a throwaway home.
 */
export async function installedPluginLoad(cache: Readonly<Record<string, unknown>>, env: Readonly<Record<string, string>> = {}, toml = ''): Promise<InstalledPluginLoad> {
  const scope = await installedCodexHome('codex-plugin-load-');
  const { home, codexHome, work } = scope;
  const dumps = join(scope.base, 'dumps');
  await mkdir(dumps);
  const sent = new Set<string>();
  const listener = await installedCodexListener(scope, (request: IncomingMessage, response: ServerResponse) => {
    for (const [name, value] of Object.entries(request.headers)) if (name.startsWith('x-') || name === 'authorization') sent.add(String(value));
    response.statusCode = 404;
    response.end();
  });
  const server = join(dumps, 'server.cjs');
  await writeFile(server, DUMPER(dumps));
  const fill = (text: string) => text.replace(/\{\{URL:([a-z0-9_-]+)\}\}/gu, (_, name: string) => `${listener.url}/${name}`)
    .replaceAll('{{SERVER}}', server);
  const pluginRoot = join(codexHome, 'plugins', 'cache', 'census-mkt', 'censusplug');
  for (const [path, content] of Object.entries(cache)) {
    await mkdir(dirname(join(pluginRoot, path)), { recursive: true });
    await writeFile(join(pluginRoot, path), fill(typeof content === 'string' ? content : JSON.stringify(content)));
  }
  await writeInstalledCodexConfig(codexHome, 'model_provider = "offline"\n[model_providers.offline]\nname = "Offline"\n'
    + `base_url = "http://127.0.0.1:9/v1"\n${toml}[plugins."censusplug@census-mkt"]\nenabled = true\n`);
  // The stdio server runs from, and records its environment in, a directory of the test's the launch is given.
  const codex = spawnInstalledCodex(['app-server'], { home, codexHome, cwd: work, env, paths: [dumps] });
  try {
    const answers = new Map<number, (answer: { result?: Record<string, unknown> }) => void>();
    createInterface({ input: codex.stdout }).on('line', (line) => {
      const answer = JSON.parse(line) as { id?: number; result?: Record<string, unknown> };
      if (answer.id !== undefined) answers.get(answer.id)?.(answer);
    });
    let next = 1;
    const request = (method: string, params: object) => Promise.race([
      new Promise<{ result?: Record<string, unknown> }>((resolve) => {
        const id = next++;
        answers.set(id, resolve);
        codex.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      }),
      new Promise<{ result?: Record<string, unknown> }>((resolve) => { setTimeout(() => resolve({}), 20_000); }),
    ]);
    await request('initialize', { clientInfo: { name: 'census', title: 'census', version: '0.0.0' }, capabilities: { experimentalApi: true } });
    codex.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
    const { result: read } = await request('config/read', { includeLayers: false, cwd: work });
    const status = await request('mcpServerStatus/list', { limit: 32, detail: 'full' });
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    for (const file of await readdir(dumps)) {
      if (!file.startsWith('dump-')) continue;
      for (const value of Object.values(JSON.parse(await readFile(join(dumps, file), 'utf8')) as Record<string, string>)) sent.add(value);
    }
    const config = (read?.config ?? {}) as Record<string, unknown>;
    const servers = await readCodexPluginServers(codexHome, config, AbortSignal.timeout(10_000));
    const credentials = createCodexCredentialSet({ env: { ...env } });
    credentials.learnPluginServers(servers);
    const realRoot = await realpath(pluginRoot);
    return {
      loaded: ((status.result?.data ?? []) as { name: string }[]).map(({ name }) => name).sort(),
      sent: [...sent], read: [...new Set([...servers.codex, ...servers.agent].map(({ name }) => name))].sort(),
      learned: (value) => credentials.exposes(`before ${value} after`),
      root: (version) => join(realRoot, version),
    };
  } finally {
    codex.kill('SIGTERM');
    await listener.close();
    await scope.dispose();
  }
}
