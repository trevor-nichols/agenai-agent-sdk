// ------------------------------------------------------------------------------------------------
//                signOutTarget.ts - The provider an instance's model uses, and its sign-out integration when no login was selected (D32)
// ------------------------------------------------------------------------------------------------

import { nativeId, nativeRecord } from '../events/types.js';
import type { OpenCodeNative } from '../raw.js';
import type { OpenCodeHttpClient } from '../transport/client.js';

type Client = Pick<OpenCodeHttpClient, 'request'>;

function providerOf(model: OpenCodeNative | undefined): string | undefined {
  if (typeof model !== 'string') return nativeId(nativeRecord(model)?.providerID);
  const separator = model.indexOf('/');
  return separator > 0 ? nativeId(model.slice(0, separator)) : undefined;
}

/**
 * The provider of the model OpenCode's configuration sets (the last document that sets `model`); undefined when no
 * document sets one, null when the answer is not a list of documents or any `model` it carries cannot be read.
 */
function configuredProvider(documents: unknown): string | null | undefined {
  if (!Array.isArray(documents)) return null;
  let provider: string | undefined;
  for (const entry of documents) {
    const document = nativeRecord(entry);
    if (!document) return null;
    if (document.info === undefined) continue;
    const info = nativeRecord(document.info);
    if (!info) return null;
    if (info.model === undefined) continue;
    provider = providerOf(info.model);
    if (!provider) return null;
  }
  return provider;
}

/** The provider of OpenCode's configured model, else of its default model; undefined when either is unclear. */
export async function resolveOpenCodeModelProvider(client: Client, signal: AbortSignal | undefined): Promise<string | undefined> {
  const read = (operation: string, path: string) => client.request({ operation, method: 'GET', path, located: true, ...(signal ? { signal } : {}) });
  const configured = configuredProvider(await read('config.get', '/api/config'));
  if (configured === null) return undefined;
  return configured ?? nativeId(nativeRecord(nativeRecord(await read('model.default', '/api/model/default'))?.data)?.providerID);
}

/**
 * The integration this instance signs in to: its model's provider, linked to its integration by OpenCode's own provider
 * record (only `id` and `integrationID` are read, never its settings). Undefined when any step is unanswered or unclear.
 */
export async function resolveOpenCodeSignOutIntegration(client: Client, signal: AbortSignal | undefined): Promise<string | undefined> {
  const providerId = await resolveOpenCodeModelProvider(client, signal);
  if (!providerId) return undefined;
  const read = (operation: string, path: string) => client.request({ operation, method: 'GET', path, located: true, ...(signal ? { signal } : {}) });
  const provider = nativeRecord(nativeRecord(await read('provider.get', `/api/provider/${encodeURIComponent(providerId)}`))?.data);
  return provider && provider.id === providerId ? nativeId(provider.integrationID) : undefined;
}
