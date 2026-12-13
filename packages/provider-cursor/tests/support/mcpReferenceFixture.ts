// ------------------------------------------------------------------------------------------------
//                mcpReferenceFixture.ts - Configuration fixtures and published text for the MCP reference tests
// ------------------------------------------------------------------------------------------------

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext } from 'node:test';
import type { CursorProviderOptions } from '../../src/node/index.js';
import { createScriptedCursorSdk } from '../../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from '../support.js';
import { compatibility } from './recordings.js';

export const set = 'MS010_REFERENCE_SET';
export const unset = 'MS010_REFERENCE_UNSET';
export const value = 'tv-0000-reference-value';
export const fallback = 'tv-0000-default-literal';
export type Source = 'inline' | 'project' | 'user' | 'plugin' | 'marketplace';
export const sources: readonly Source[] = ['inline', 'project', 'user', 'plugin', 'marketplace'];

// Cursor expands ${NAME}, ${env:NAME} and ${NAME:-default} in configuration files and plugin
// files, and nothing in inline servers. The MCP transports send a bare $NAME literally.
// Braced reference-only syntax stays visible whenever it passes through.
export const forms = [
  { name: '${NAME}, unset', reference: '${' + unset + '}', expanded: false, printed: value },
  { name: '${NAME:-}', reference: '${' + unset + ':-}', expanded: false, printed: value },
  { name: '$NAME', reference: '$' + set, expanded: false, printed: value },
  { name: '${env.NAME}', reference: '${env.' + set + '}', expanded: false, printed: value },
  { name: '${NAME}, set', reference: '${' + set + '}', expanded: true, printed: value },
  { name: 'a non-empty default', reference: '${' + unset + ':-' + fallback + '}', expanded: true, printed: fallback },
] as const;

export const url = 'https://example.invalid/mcp';
export const header = (name: string, entry: string) => ({ url, headers: { [name]: entry } });
export const env = (name: string, entry: string) => ({ command: 'mcp-remote', env: { [name]: entry } });
export const clientSecret = (entry: string) => ({ url, auth: { CLIENT_ID: 'fixture-client', CLIENT_SECRET: entry } });

export type Server = NonNullable<CursorProviderOptions['mcpServers']>[string];

export async function configurationFixture(t: TestContext, source: Source, manifest = false) {
  const area = await mkdtemp(join(tmpdir(), 'cursor-references-'));
  const home = join(area, 'home');
  const workspace = join(area, 'workspace');
  await mkdir(workspace, { recursive: true });
  const prior = { HOME: process.env.HOME, [set]: process.env[set], [unset]: process.env[unset],
    MS010_MATRIX_UNSET_TOKEN: process.env.MS010_MATRIX_UNSET_TOKEN, MS010_MATRIX_UNSET: process.env.MS010_MATRIX_UNSET };
  process.env.HOME = home;
  process.env[set] = value;
  delete process.env[unset];
  delete process.env.MS010_MATRIX_UNSET_TOKEN;
  delete process.env.MS010_MATRIX_UNSET;
  t.after(async () => {
    for (const [name, previous] of Object.entries(prior)) if (previous === undefined) delete process.env[name]; else process.env[name] = previous;
    await rm(area, { recursive: true, force: true });
  });
  if (source === 'inline') return { workspace, configure: async (server: Server): Promise<CursorProviderOptions> =>
    ({ settingSources: [], mcpServers: { relay: server } }) };
  const file = {
    project: join(workspace, '.cursor/mcp.json'),
    user: join(home, '.cursor/mcp.json'),
    plugin: join(home, '.cursor/plugins/local/probe', manifest ? 'plugin.json' : '.mcp.json'),
    marketplace: join(home, '.cursor/plugins/cache/cursor-public/fixture-plugin/1.0.0', manifest ? 'plugin.json' : '.mcp.json'),
  }[source];
  await mkdir(dirname(file), { recursive: true });
  if (source === 'marketplace') await writeFile(join(dirname(file), '.cache-complete'), '');
  const settingSources = [source === 'project' || source === 'user' ? source : 'plugins'] as const;
  return { workspace, async configure(server: Server, writeJson = JSON.stringify): Promise<CursorProviderOptions> {
    const servers = { relay: server };
    await writeFile(file, writeJson(manifest ? { name: 'fixture', mcpServers: [servers] } : { mcpServers: servers }));
    return { settingSources };
  } };
}

export async function configured(t: TestContext, source: Source, server: Server,
  writeJson: (configuration: unknown) => string = JSON.stringify, manifest = false) {
  const { workspace, configure } = await configurationFixture(t, source, manifest);
  return { workspace, options: await configure(server, writeJson) };
}

export async function published(text: string, workspace: string, options: CursorProviderOptions) {
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [{ source: 'delta', payload: { type: 'text-delta', text } }] });
  const { registry, instance } = await open({ ...options, sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
    return events(await collect(session.startTurn(turn).outputs)).flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
  } finally { await registry.dispose(); }
}

export const unsetB = 'MS010_REFERENCE_UNSET_B';
export const [u, v] = ['${' + unset + '}', '${' + unsetB + '}'];
