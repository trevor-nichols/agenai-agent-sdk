// ------------------------------------------------------------------------------------------------
//                redactedLayers.ts - Each value Codex types `RedactedString`, read from the config.toml layer that set it - Dependencies: pluginServers, redactedSites, tomlDocument
// ------------------------------------------------------------------------------------------------

import { join } from 'node:path';

import { codexProjectFolders, codexProjectRootMarkers } from './projectFolders.js';
import { readCodexTextFile } from './pluginServers.js';
import { codexLiteralCredentialSites, codexRedactedSites, type CodexRedactedEntry, type CodexRedactedSite } from './redactedSites.js';
import { isCodexTomlTable, parseCodexToml, type CodexTomlDocument, type CodexTomlValue } from './tomlDocument.js';

/** Codex's system layer on Unix, which it reads beside the user's `config.toml`. */
export const CODEX_SYSTEM_CONFIG = '/etc/codex/config.toml';
/** The managed layer on Unix, which Codex opens beside the system one. */
export const CODEX_MANAGED_CONFIG = '/etc/codex/managed_config.toml';

export interface CodexRedactedLayers {
  readonly entries: readonly CodexRedactedEntry[];
  /** An exporter header came from a layer the provider cannot read: MDM, a cloud bundle, `-c` flags, or a file it cannot parse. */
  readonly unread: boolean;
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The `config.toml` a layer is, from `config/read`'s `ConfigLayerSource`; undefined for a layer without one. */
function layerFile(origin: unknown): string | undefined {
  const source = record(record(origin).name);
  const file = (value: unknown) => typeof value === 'string' && value !== '' ? value : undefined;
  switch (source.type) {
    case 'user': case 'system': case 'legacyManagedConfigTomlFromFile': return file(source.file);
    case 'project': return file(source.dotCodexFolder) && join(source.dotCodexFolder as string, 'config.toml');
    default: return undefined;
  }
}

const lookup = (value: CodexTomlValue | undefined, path: readonly string[]): CodexTomlValue | undefined =>
  path.reduce<CodexTomlValue | undefined>((node, part) => Array.isArray(node) ? node[Number(part)]
    : isCodexTomlTable(node) ? node[part] : undefined, value);

export function codexTomlCredentialEntry(site: CodexRedactedSite, value: string, document: CodexTomlDocument): CodexRedactedEntry {
  const owner = lookup(document.root, site.path.slice(0, -1));
  const authored = typeof owner === 'object' ? document.stringAt(owner, site.path.at(-1)!) : undefined;
  const raw = authored !== undefined && authored.raw !== value ? [authored.raw] : [];
  return { key: site.key, ...(site.name === undefined ? {} : { name: site.name }), value, raw,
    ...(authored === undefined ? {} : { syntax: authored.syntax }) };
}

/**
 * Each value Codex types `RedactedString`, read from the layer `config/read`'s `origins` names for it, as that file
 * holds it, whatever `config/read` shows. Codex shows every exporter header as `[redacted]`, so one whose layer has no
 * file, does not parse or no longer holds it is unread; any other site's shown value stands for it. Every layer file
 * `origins` names, and each of `layers` (the system and user files Codex rebuilds its exporters from on every account
 * change, a routine token refresh included), is also read whole, so a value a file gained after this `config/read`
 * is learned too.
 */
export async function readCodexRedactedLayers(read: unknown, signal: AbortSignal, layers: readonly string[] = [],
  refusedCwd?: string): Promise<CodexRedactedLayers> {
  const origins = record(record(read).origins);
  const config = record(record(read).config);
  const literalSites = codexLiteralCredentialSites(config);
  const shown = new Map(literalSites.map((site) => [JSON.stringify(site.path), site.shown]));
  const documents = new Map<string, Promise<CodexTomlDocument | undefined>>();
  const document = (path: string) => {
    if (!documents.has(path)) {
      documents.set(path, readCodexTextFile(path, signal).then((text) => text === undefined ? undefined : parseCodexToml(text)).catch((error: unknown) => {
        if (signal.aborted) throw error;
        return undefined;
      }));
    }
    return documents.get(path)!;
  };
  const entries: CodexRedactedEntry[] = [];
  let unread = false;
  for (const site of [...codexRedactedSites(config), ...literalSites]) {
    const file = layerFile(origins[site.path.join('.')]);
    const found = file === undefined ? undefined : await document(file);
    const value = found && lookup(found.root, site.path);
    // Literal sites already have their effective value from config/read. Only recover its spelling.
    if (typeof value !== 'string' || (shown.has(JSON.stringify(site.path)) && value !== site.shown)) {
      if (site.masked) unread = true;
      continue;
    }
    entries.push(codexTomlCredentialEntry(site, value, found!));
  }
  const files = new Set([...Object.values(origins).flatMap((origin) => layerFile(origin) ?? []), ...layers]);
  if (refusedCwd !== undefined) {
    const byPrecedence = [CODEX_MANAGED_CONFIG, ...layers.filter((file) => file !== CODEX_MANAGED_CONFIG).reverse()];
    const available = await Promise.all(byPrecedence.map(document));
    const markers = available.map((file) => codexProjectRootMarkers(record(file?.root).project_root_markers))
      .find((value) => value !== undefined);
    for (const folder of await codexProjectFolders(refusedCwd, markers, signal)) files.add(join(folder, 'config.toml'));
  }
  for (const file of files) {
    const found = await document(file);
    if (!found) continue;
    const root = record(found.root);
    for (const site of codexRedactedSites(root)) {
      if (typeof site.shown === 'string') entries.push(codexTomlCredentialEntry(site, site.shown, found));
    }
    for (const site of codexLiteralCredentialSites(root)) {
      if (typeof site.shown === 'string' && (read === undefined || shown.get(JSON.stringify(site.path)) === site.shown)) {
        entries.push(codexTomlCredentialEntry(site, site.shown, found));
      }
    }
  }
  return { entries, unread };
}
