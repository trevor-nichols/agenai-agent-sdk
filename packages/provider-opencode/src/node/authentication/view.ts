// ------------------------------------------------------------------------------------------------
//                view.ts - How OpenCode can authenticate this instance: its connections and model provider (D32)
// ------------------------------------------------------------------------------------------------

import type { OpenCodeDisplay } from '../displayText.js';
import { nativeId, nativeRecord } from '../events/types.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from '../transport/client.js';
import { readOpenCodeIntegrations, type OpenCodeAccountIdentity, type OpenCodeIntegrationList } from './connections.js';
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
  readonly modelIntegrationId?: string;
}

/**
 * OpenCode's `GET /api/provider` lists the providers it activated: through a saved account, a variable, or its own
 * configuration (its free `opencode` models need no sign-in). Only ids are read, never settings.
 */
async function activeProvider(client: Client, id: string, signal: AbortSignal | undefined) {
  const list = nativeRecord(await client.request({ operation: 'provider.list', method: 'GET', path: '/api/provider', located: true,
    ...(signal ? { signal } : {}) }))?.data;
  if (!Array.isArray(list) || list.length > PROVIDERS_MAX) throw new OpenCodeTransportError('protocol_error', 'provider.list');
  const matches = list.map(nativeRecord).filter((entry) => entry?.id === id);
  if (matches.length > 1) throw new OpenCodeTransportError('protocol_error', 'provider.list');
  const modelIntegrationId = nativeId(matches[0]?.integrationID);
  return { modelProvider: Object.freeze({ id, active: matches.length === 1 }), ...(modelIntegrationId ? { modelIntegrationId } : {}) };
}

/** Every authentication view is read here: the integration list first, which waits for OpenCode's plugins. */
export async function readOpenCodeAuthenticationView(client: Client, display: OpenCodeDisplay,
  signal?: AbortSignal, selected?: OpenCodeAccountIdentity): Promise<OpenCodeAuthenticationView> {
  const list = await readOpenCodeIntegrations(client, display, signal, selected);
  const model = await (async () => {
    const id = await resolveOpenCodeModelProvider(client, signal);
    return id ? activeProvider(client, id, signal) : { modelProvider: null };
  })().catch(() => ({ modelProvider: null }));
  return Object.freeze({ ...list, ...model });
}
