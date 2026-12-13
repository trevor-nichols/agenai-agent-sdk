// ------------------------------------------------------------------------------------------------
//                unwritten.ts - Requests Node's HTTP client holds unwritten for a server, so a stop waits until each is written
// ------------------------------------------------------------------------------------------------

import { subscribe } from 'node:diagnostics_channel';

type Channeled = Readonly<{ request?: { readonly origin?: unknown } }>;
type Watch = Readonly<{ requests: Set<object>; waiters: Set<() => void> }>;

/**
 * Node 24's HTTP client sets a socket's type of service as it writes a request there, and throws, uncaught, when the
 * server already reset that connection. So a server the provider stops receives its signal only once every request Node
 * holds for it was written, answered or failed. Nothing on the wire is aborted for it (item 7).
 */
const watched = new Map<string, Watch>();
let observing = false;

function watchOf(message: unknown): { request: object; watch: Watch } | undefined {
  const { request } = message as Channeled;
  if (!request) return undefined;
  let origin: string;
  try { origin = new URL(String(request.origin)).origin; } catch { return undefined; }
  const watch = watched.get(origin);
  return watch && { request, watch };
}

function resume(watch: Watch): void {
  for (const waiter of watch.waiters) waiter();
  watch.waiters.clear();
}

function observe(): void {
  if (observing) return;
  observing = true;
  subscribe('undici:request:create', (message) => {
    const found = watchOf(message);
    found?.watch.requests.add(found.request);
  });
  for (const name of ['undici:client:sendHeaders', 'undici:request:headers', 'undici:request:error']) {
    subscribe(name, (message) => {
      const found = watchOf(message);
      if (found?.watch.requests.delete(found.request) && found.watch.requests.size === 0) resume(found.watch);
    });
  }
}

/** Watches `origin` from before its first request until `release`; `pending` settles once Node holds none unwritten. */
export function watchOpenCodeRequests(url: string | URL): Readonly<{ pending: () => Promise<void> | undefined; release: () => void }> {
  observe();
  const { origin } = new URL(url);
  const watch: Watch = { requests: new Set(), waiters: new Set() };
  watched.set(origin, watch);
  return Object.freeze({
    pending: () => (watch.requests.size > 0 ? new Promise<void>((resolve) => { watch.waiters.add(resolve); }) : undefined),
    release() {
      if (watched.get(origin) === watch) watched.delete(origin);
      watch.requests.clear();
      resume(watch);
    },
  });
}
