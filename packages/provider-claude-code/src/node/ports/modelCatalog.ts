// ------------------------------------------------------------------------------------------------
//                modelCatalog.ts - Claude Code's model list before any session
// ------------------------------------------------------------------------------------------------
// The list comes from Claude Code itself: `initializationResult().models` of a short-lived query in the
// catalog working directory, or `supportedModels()` when the initialization lists none. A session's own
// initialization refreshes it. It is cached per instance until a login or sign-out changes the account.
// Callers share one discovery; when the last of them aborts, the discovery's query is closed and its
// process group ended before that caller's read rejects (D47).

import { claudeCodeModelList } from '../configuration.js';
import type { NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeNativeQueries } from './nativeQuery.js';

export interface ClaudeCodeModelCatalog {
  /** The current list; empty until Claude Code has reported one. */
  readonly models: () => readonly NativeRecord[];
  readonly revision: () => number;
  /** Claude Code's list, discovered when no current list is cached. */
  readonly read: (signal?: AbortSignal) => Promise<readonly NativeRecord[]>;
  /** A session's initialization reported this list. */
  readonly observe: (models: readonly NativeRecord[]) => void;
  /** The account changed: the next read discovers again. */
  readonly invalidate: () => void;
}

export function createClaudeCodeModelCatalog(input: {
  readonly queries: ClaudeCodeNativeQueries;
  readonly cwd: string;
}): ClaudeCodeModelCatalog {
  let models: readonly NativeRecord[] | undefined;
  let generation = 0;
  let revision = 1;
  let pending: { readonly promise: Promise<readonly NativeRecord[]>; readonly controller: AbortController; callers: number } | undefined;

  function store(next: readonly NativeRecord[]): void {
    if (models !== undefined && JSON.stringify(models) === JSON.stringify(next)) return;
    models = next;
    revision += 1;
  }

  function discover(): NonNullable<typeof pending> {
    const started = generation;
    const controller = new AbortController();
    const promise = input.queries.read({ purpose: 'claude_code_catalog_discovery', cwd: input.cwd, signal: controller.signal }, async (connection) => {
      const initialized = claudeCodeModelList(connection.initialization.raw.models);
      if (initialized.length > 0 || typeof connection.query.supportedModels !== 'function') return initialized;
      return claudeCodeModelList(await connection.query.supportedModels());
    }).then((list) => {
      if (generation === started) store(list);
      return list;
    }).finally(() => { if (pending?.promise === promise) pending = undefined; });
    return { promise, controller, callers: 0 };
  }

  return Object.freeze({
    models: () => models ?? [],
    revision: () => revision,
    async read(signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (models !== undefined) return models;
      const discovery = (pending ??= discover());
      discovery.callers += 1;
      if (!signal) return discovery.promise;
      return new Promise<readonly NativeRecord[]>((resolve, reject) => {
        const abort = () => {
          discovery.callers -= 1;
          if (discovery.callers > 0) return reject(signal.reason);
          if (pending === discovery) pending = undefined;
          discovery.controller.abort(signal.reason);
          void discovery.promise.then(() => reject(signal.reason), () => reject(signal.reason));
        };
        signal.addEventListener('abort', abort, { once: true });
        discovery.promise.then((list) => { signal.removeEventListener('abort', abort); resolve(list); },
          (error: unknown) => { signal.removeEventListener('abort', abort); reject(error); });
      });
    },
    observe(next: readonly NativeRecord[]) {
      if (next.length > 0) store(next);
    },
    invalidate() {
      generation += 1;
      models = undefined;
      pending = undefined;
      revision += 1;
    },
  });
}
