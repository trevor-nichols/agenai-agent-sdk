// ------------------------------------------------------------------------------------------------
//                nativeSurfaceNames.ts - Every name Codex's surface is known by, from four sources, and what an inventory misses - Dependencies: nativeSurfaceSchema, plantedTurns
// ------------------------------------------------------------------------------------------------

import { readdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

import { CODEX_RECORDED_RELEASES, readCodexRelease } from './codexReleases.js';
import type { CodexNativeSurfaceEntry } from './nativeSurfaceEntries.js';
import { CODEX_NATIVE_SURFACE_KINDS, type CodexNativeSurface, type CodexNativeSurfaceKind } from './nativeSurfaceSchema.js';
import { installedCodexHome, spawnInstalledCodex, writeInstalledCodexConfig } from './installedCodex.js';
import { PLANTING_TURNS } from './plantedTurns.js';

/** `schema`: Codex's generated schema; `advertised`: the methods its decoder accepts; `recorded`: recorded traffic; `provider`: this provider's source. */
export type CodexSurfaceSource = 'schema' | 'advertised' | 'recorded' | 'provider';
export interface CodexSurfaceName { readonly kind: CodexNativeSurfaceKind; readonly name: string; readonly source: CodexSurfaceSource }

const PACKAGE = new URL('../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, PACKAGE), 'utf8');

// ------------------------------------------------------------------------------------------------
//                Advertised
// ------------------------------------------------------------------------------------------------

/** The request methods Codex's own answer to an unknown method lists ("expected one of `initialize`, …"). */
export function codexAdvertisedRequests(message: string): readonly string[] {
  const listed = /expected one of (.*)$/su.exec(message)?.[1];
  return listed === undefined ? [] : [...new Set([...listed.matchAll(/`([^`]+)`/gu)].map(([, name]) => name!))].sort();
}

/** The request methods `release`'s decoder accepts (`releases/<release>/advertised.json`). */
export function recordedCodexAdvertisement(release: string): Readonly<{ source: string; client_request: readonly string[] }> {
  return readCodexRelease(release, 'advertised.json');
}

/** The request methods any recorded release's decoder accepts. */
export const recordedCodexAdvertisements = (): readonly string[] =>
  [...new Set(CODEX_RECORDED_RELEASES.flatMap((release) => recordedCodexAdvertisement(release).client_request))].sort();

/** Asks the installed Codex, in an empty home of its own with no credentials, which request methods it accepts. */
export async function advertisedByInstalledCodex(): Promise<readonly string[]> {
  const scope = await installedCodexHome('codex-native-surface-advertised-');
  await writeInstalledCodexConfig(scope.codexHome);
  const codex = spawnInstalledCodex(['app-server'], { home: scope.home, codexHome: scope.codexHome, cwd: scope.work });
  try {
    const answers = new Map<number, (answer: { error?: { message?: string } }) => void>();
    createInterface({ input: codex.stdout }).on('line', (line) => {
      const message = JSON.parse(line) as { id?: number; method?: string; error?: { message?: string } };
      if (message.id !== undefined && message.method === undefined) answers.get(message.id)?.(message);
    });
    const request = (id: number, method: string, params: object) => new Promise<{ error?: { message?: string } }>((resolve) => {
      answers.set(id, resolve);
      codex.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
    await request(1, 'initialize', { clientInfo: { name: 'agen_ai_provider_codex_inventory', version: '0.0.0' }, capabilities: { experimentalApi: true } });
    return codexAdvertisedRequests((await request(2, 'agenAiInventory/notAMethod', {})).error?.message ?? '');
  } finally {
    codex.kill();
    await scope.dispose();
  }
}

// ------------------------------------------------------------------------------------------------
//                Recorded And Provider Source
// ------------------------------------------------------------------------------------------------

/** Every message Codex sent in the recordings: a request when it has an id, else a notification. */
export function recordedTrafficNames(): readonly CodexSurfaceName[] {
  const found = new Map<string, CodexSurfaceName>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
    const message = value as { method?: unknown; id?: unknown; params?: unknown };
    if (typeof message.method === 'string' && ('params' in message || 'id' in message)) {
      const kind = message.id === undefined ? 'server_notification' : 'server_request';
      found.set(`${kind} ${message.method}`, { kind, name: message.method, source: 'recorded' });
    }
    Object.values(value).forEach(walk);
  };
  walk(Object.values(PLANTING_TURNS));
  const fixtures = (directory: string): string[] => readdirSync(new URL(directory, PACKAGE), { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.'))
    .flatMap((entry) => entry.isDirectory() ? fixtures(`${directory}${entry.name}/`) : entry.name.endsWith('.json') ? [`${directory}${entry.name}`] : []);
  for (const file of fixtures('fixtures/')) walk(JSON.parse(read(file)));
  return [...found.values()];
}

const sourceFiles = (directory: string): string[] => readdirSync(new URL(directory, PACKAGE), { withFileTypes: true })
  .filter((entry) => !entry.name.startsWith('.'))
  .flatMap((entry) => entry.isDirectory() ? sourceFiles(`${directory}${entry.name}/`) : entry.name.endsWith('.ts') ? [`${directory}${entry.name}`] : []);

/** What the provider sends (`request`, `notify`), and every notification and server request it declares it knows. */
export function providerSourceNames(): readonly CodexSurfaceName[] {
  const names: CodexSurfaceName[] = [];
  for (const file of sourceFiles('src/node/')) {
    const text = read(file);
    for (const [, method] of text.matchAll(/\brequest\(\s*["']([^"']+)["']/gu)) names.push({ kind: 'client_request', name: method!, source: 'provider' });
    for (const [, method] of text.matchAll(/\bnotify\(\s*["']([^"']+)["']/gu)) names.push({ kind: 'client_notification', name: method!, source: 'provider' });
  }
  const declared = /const CODEX_DECLARED_METHODS[^=]*= new Set\(\[([\s\S]*?)\]\);/u.exec(read('src/node/nativeTolerance.ts'))?.[1] ?? '';
  for (const [, method] of declared.matchAll(/'([^']+)'/gu)) names.push({ kind: 'server_notification', name: method!, source: 'provider' });
  return names;
}

// ------------------------------------------------------------------------------------------------
//                The Check
// ------------------------------------------------------------------------------------------------

/** Every name of every source; a provider-declared server message counts under whichever server kind Codex gives it. */
export function codexSurfaceNames(schema: CodexNativeSurface, advertised: readonly string[], recorded = recordedTrafficNames(),
  provider = providerSourceNames()): readonly CodexSurfaceName[] {
  return [
    ...CODEX_NATIVE_SURFACE_KINDS.flatMap((kind) => schema.surface[kind].map((name): CodexSurfaceName => ({ kind, name, source: 'schema' }))),
    ...advertised.map((name): CodexSurfaceName => ({ kind: 'client_request', name, source: 'advertised' })),
    ...recorded,
    ...provider,
  ];
}

const isServerKind = (kind: CodexNativeSurfaceKind) => kind === 'server_notification' || kind === 'server_request';

/** What the inventory misses or doubles: a name of any source without exactly one disposition, or a disposition no source names. */
export function codexInventoryProblems(inventory: readonly CodexNativeSurfaceEntry[], names: readonly CodexSurfaceName[]): readonly string[] {
  const disposed = (name: CodexSurfaceName) => inventory.filter((entry) => entry.name === name.name
    && (entry.kind === name.kind || (name.source === 'provider' && isServerKind(name.kind) && isServerKind(entry.kind))));
  const problems = names.flatMap((name) => {
    const count = disposed(name).length;
    return count === 1 ? [] : [`${name.source} ${name.kind} ${name.name}: ${count} dispositions`];
  });
  const named = (entry: CodexNativeSurfaceEntry) => names.some((name) => name.name === entry.name && name.kind === entry.kind);
  return [...new Set([...problems, ...inventory.filter((entry) => !named(entry)).map((entry) => `${entry.kind} ${entry.name}: no source names it`)])];
}
