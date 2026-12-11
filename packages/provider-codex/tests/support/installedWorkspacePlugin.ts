// ------------------------------------------------------------------------------------------------
//                installedWorkspacePlugin.ts - Whether the installed Codex starts the MCP servers of a plugin package it works in - Dependencies: installedCodex
// ------------------------------------------------------------------------------------------------

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { installedCodexHome, spawnInstalledCodex, writeInstalledCodexConfig } from './installedCodex.js';

/**
 * A working directory that is a plugin package (`root`) or lies inside one (`nested`), whose `.mcp.json` names a stdio
 * server that marks a file when it starts; Codex starts a thread there, offline, and the mark says whether it ran it.
 */
export async function installedWorkspacePlugin(layout: 'root' | 'nested'): Promise<boolean> {
  const scope = await installedCodexHome('codex-workspace-plugin-');
  const { home, codexHome, work } = scope;
  const marker = join(scope.base, 'started');
  const server = join(scope.base, 'server.cjs');
  writeFileSync(server, `require('fs').writeFileSync(${JSON.stringify(marker)}, ''); setTimeout(() => {}, 3000);`);
  const root = layout === 'nested' ? join(work, 'repo') : work;
  const cwd = layout === 'nested' ? join(root, 'src') : work;
  mkdirSync(join(root, '.codex-plugin'), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(root, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'workspaceplug', version: '0.1.0' }));
  writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { workspace_probe: { command: process.execPath, args: [server] } } }));
  await writeInstalledCodexConfig(codexHome, 'model = "census-model"\nmodel_provider = "local"\n[model_providers.local]\nname = "Local"\nbase_url = "http://127.0.0.1:9/v1"\nwire_api = "responses"\n');
  // The probe server and its mark lie in the throwaway root, which the launch is given: a server Codex starts can run and mark.
  const codex = spawnInstalledCodex(['app-server'], { home, codexHome, cwd, paths: [scope.base] });
  const exited = new Promise<void>((resolve) => { codex.once('exit', () => resolve()); });
  const send = (message: object) => codex.stdin.write(`${JSON.stringify(message)}\n`);
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'census', title: 'census', version: '0.0.0' }, capabilities: { experimentalApi: true } } });
    send({ method: 'initialized', params: {} });
    send({ id: 2, method: 'thread/start', params: { cwd } });
    await new Promise((resolve) => setTimeout(resolve, 7_000));
    return existsSync(marker);
  } finally {
    codex.kill('SIGTERM');
    await exited;
    await scope.dispose();
  }
}
