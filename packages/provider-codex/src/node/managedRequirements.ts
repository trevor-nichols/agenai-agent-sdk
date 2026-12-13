import { CODEX_AMBIENT_UNTRACED_SITES } from './credentialSources.js';
import { readCodexTextFile } from './pluginServers.js';
import { codexRecord } from './protocol.js';
import { codexTomlCredentialEntry } from './redactedLayers.js';
import { codexOAuthUrlSites, type CodexRedactedEntry } from './redactedSites.js';
import { parseCodexToml, type CodexTomlDocument } from './tomlDocument.js';

const SYSTEM_REQUIREMENTS = '/etc/codex/requirements.toml';

export interface CodexLocalRequirements {
  readonly entries: readonly CodexRedactedEntry[];
  readonly browserHeaders: readonly CodexRedactedEntry[];
  readonly network: boolean;
  readonly unread: boolean;
  readonly untraced: readonly string[];
}

export const CODEX_LOCAL_REQUIREMENTS_UNREAD: CodexLocalRequirements = {
  entries: [], browserHeaders: [], network: false, unread: true,
  untraced: [CODEX_AMBIENT_UNTRACED_SITES.configServerOAuthUrls],
};

function codexLocalBrowserHeaders(document: CodexTomlDocument): CodexRedactedEntry[] {
  const browser = codexRecord(codexRecord(document.root).browser_use);
  const headers = codexRecord(browser.extension).request_headers;
  if (!Array.isArray(headers)) return [];
  return headers.flatMap((header, index) => {
    const { name, value } = codexRecord(header);
    if (typeof name !== 'string' || typeof value !== 'string') return [];
    const path = ['browser_use', 'extension', 'request_headers', String(index), 'value'];
    return [codexTomlCredentialEntry({ key: 'managedHeader', name, path, shown: value }, value, document)];
  });
}

export function codexManagedBrowserHeaders(local: CodexLocalRequirements | undefined,
  requirements: Readonly<Record<string, unknown>>): readonly CodexRedactedEntry[] {
  const browser = codexRecord(requirements.browserUse);
  const headers = codexRecord(browser.extension).requestHeaders;
  if (!Array.isArray(headers)) return local?.browserHeaders ?? [];
  return headers.flatMap((header) => {
    const { name, value } = codexRecord(header);
    if (typeof name !== 'string' || typeof value !== 'string') return [];
    const matching = local?.browserHeaders.filter((entry) => entry.name === name && entry.value === value) ?? [];
    return matching.length > 0 ? matching : [{ key: 'managedHeader', name, value, raw: [] }];
  });
}

export async function readCodexLocalRequirements(signal: AbortSignal): Promise<CodexLocalRequirements> {
  const entries: CodexRedactedEntry[] = [];
  const untraced: string[] = [];
  // Preserve the distinction between a host with no requirements file and a file whose contents we cannot see.
  const document = await readCodexTextFile(SYSTEM_REQUIREMENTS, signal)
    .then((text) => text === undefined ? undefined : parseCodexToml(text))
    .catch((error: unknown) => {
      if (signal.aborted) throw error;
      return null;
    });
  if (document === null) return CODEX_LOCAL_REQUIREMENTS_UNREAD;
  const root = codexRecord(document?.root);
  const networkPaths = [['network_proxy'], ['experimental_network'], ['permissions', 'network']];
  let localNetwork = false;
  if (document) {
    for (const path of networkPaths) {
      const network = path.reduce<unknown>((node, key) => codexRecord(node)[key], root);
      if (network === undefined) continue;
      localNetwork = true;
      const injections = codexRecord(network).header_injections;
      if (!Array.isArray(injections)) continue;
      for (const [index, injection] of injections.entries()) {
        for (const [name, value] of Object.entries(codexRecord(codexRecord(injection).headers))) {
          if (typeof value !== 'string') continue;
          entries.push(codexTomlCredentialEntry({
            key: 'managedHeader', path: [...path, 'header_injections', String(index), 'headers', name], name, shown: value,
          }, value, document));
        }
      }
    }
    const oauth = codexRecord(root.config_server).oauth;
    if (oauth !== undefined) {
      untraced.push(CODEX_AMBIENT_UNTRACED_SITES.configServerOAuth);
      for (const site of codexOAuthUrlSites(oauth, ['config_server', 'oauth'])) {
        if (typeof site.shown === 'string') entries.push(codexTomlCredentialEntry(site, site.shown, document));
      }
    }
  }
  return { entries, browserHeaders: document ? codexLocalBrowserHeaders(document) : [], network: localNetwork,
    unread: false, untraced };
}

export function codexUntracedRequirements(local: CodexLocalRequirements | undefined,
  requirements: Readonly<Record<string, unknown>>): readonly string[] {
  const sites = local?.untraced ?? [];
  return !local?.network && (local?.unread || requirements.network != null)
    ? [...sites, CODEX_AMBIENT_UNTRACED_SITES.managedHeaderInjection] : sites;
}
