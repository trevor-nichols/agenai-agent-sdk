// ------------------------------------------------------------------------------------------------
//                advertisement.ts - What the installed OpenCode offers, from its own OpenAPI document (D29)
// ------------------------------------------------------------------------------------------------

import { nativeRecord } from './events/types.js';
import type { OpenCodeNative } from './raw.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from './transport/client.js';

/** Routes the provider calls only when the installed OpenCode publishes them, as `METHOD path` in its document. */
export const OPENCODE_ROUTES = Object.freeze({
  fork: 'POST /api/session/{sessionID}/fork',
  revertStage: 'POST /api/session/{sessionID}/revert/stage',
  revertCommit: 'POST /api/session/{sessionID}/revert/commit',
  revertClear: 'DELETE /api/session/{sessionID}/revert',
});

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);
const DOCUMENT_MAX_BYTES = 16 * 1_024 * 1_024;
const documents = new WeakMap<object, Promise<ReadonlySet<string> | undefined>>();

function routesOf(document: OpenCodeNative | undefined): ReadonlySet<string> | undefined {
  const paths = nativeRecord(nativeRecord(document)?.paths);
  if (!paths) return undefined;
  const routes = new Set<string>();
  for (const [path, item] of Object.entries(paths)) {
    for (const method of Object.keys(nativeRecord(item) ?? {})) if (METHODS.has(method)) routes.add(`${method.toUpperCase()} ${path}`);
  }
  return routes;
}

/** The routes `GET /openapi.json` lists, read once per server; undefined when this OpenCode publishes no readable document. */
export function openCodeAdvertisedRoutes(client: Pick<OpenCodeHttpClient, 'request'>): Promise<ReadonlySet<string> | undefined> {
  let read = documents.get(client);
  if (!read) {
    read = client.request({ operation: 'server.openapi', method: 'GET', path: '/openapi.json', maxBytes: DOCUMENT_MAX_BYTES })
      .then(routesOf, () => undefined);
    documents.set(client, read);
  }
  return read;
}

/**
 * Whether the installed OpenCode offers `route`. A document that lists it, or does not, decides; without a readable
 * document the call is made and OpenCode's own answer decides. No version number is consulted. `signal` ends this
 * caller's wait at once, never the document's read, which other callers share.
 */
export async function openCodeOffers(client: Pick<OpenCodeHttpClient, 'request'>, route: string, signal?: AbortSignal): Promise<boolean> {
  const read = openCodeAdvertisedRoutes(client);
  const routes = signal ? await new Promise<ReadonlySet<string> | undefined>((resolve, reject) => {
    const stop = () => reject(new OpenCodeTransportError('canceled', 'server.openapi'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    void read.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  }) : await read;
  return routes === undefined || routes.has(route);
}
