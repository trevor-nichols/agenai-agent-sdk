// ------------------------------------------------------------------------------------------------
//                view.ts - How OpenCode can authenticate this instance: its connections and model provider (D32)
// ------------------------------------------------------------------------------------------------

import type { OpenCodeDisplay } from '../displayText.js';
import { nativeId, nativeRecord } from '../events/types.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from '../transport/client.js';
import { readOpenCodeIntegrations, type OpenCodeIntegrationList } from './connections.js';
import { resolveOpenCodeModelProvider } from './signOutTarget.js';

type Client = Pick<OpenCodeHttpClient, 'request'>;

const PROVIDERS_MAX = 2_048;

/** The provider of the model this instance runs, and whether OpenCode lists it among the providers it can use now. */
export interface OpenCodeModelProvider {
  readonly id: string;
  readonly active: boolean;
}

export interface OpenCodeAuthenticationView extends OpenCodeIntegrationList {
  /** Null when OpenCode's configuration, default model or active providers could not be read. */
  readonly modelProvider: OpenCodeModelProvider | null;
}

/**
 * OpenCode's `GET /api/provider` lists the providers it activated: through a saved account, a variable, or its own
 * configuration (its free `opencode` models need no sign-in). Only ids are read, never settings.
 */
async function activeProviders(client: Client, signal: AbortSignal | undefined): Promise<ReadonlySet<string>> {
  const list = nativeRecord(await client.request({ operation: 'provider.list', method: 'GET', path: '/api/provider', located: true,
    ...(signal ? { signal } : {}) }))?.data;
  if (!Array.isArray(list)) throw new OpenCodeTransportError('protocol_error', 'provider.list');
  const active = new Set<string>();
  for (const entry of list.slice(0, PROVIDERS_MAX)) {
    const id = nativeId(nativeRecord(entry)?.id);
    if (id) active.add(id);
  }
  return active;
}

/** Every authentication view is read here: the integration list first, which waits for OpenCode's plugins. */
export async function readOpenCodeAuthenticationView(client: Client, display: OpenCodeDisplay,
  signal?: AbortSignal): Promise<OpenCodeAuthenticationView> {
  const list = await readOpenCodeIntegrations(client, display, signal);
  const modelProvider = await (async () => {
    const id = await resolveOpenCodeModelProvider(client, signal);
    return id ? Object.freeze({ id, active: (await activeProviders(client, signal)).has(id) }) : null;
  })().catch(() => null);
  return Object.freeze({ ...list, modelProvider });
}
