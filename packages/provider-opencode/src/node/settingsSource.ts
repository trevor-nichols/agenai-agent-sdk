// ------------------------------------------------------------------------------------------------
//                settingsSource.ts - The instance's newest view of OpenCode's catalogs, probed lightly
// ------------------------------------------------------------------------------------------------

import type { OpenCodeEffectiveSettings } from './effectiveSettings.js';

const FRESH_MS = 5 * 60 * 1_000;
const FIRST_BACKOFF_MS = 30 * 1_000;
const MAXIMUM_BACKOFF_MS = 5 * 60 * 1_000;

export interface OpenCodeEffectiveSettingsSource {
  readonly current: () => OpenCodeEffectiveSettings | undefined;
  /** Capture the session read's cache entry before it asks OpenCode for its catalogs. */
  readonly beginObservation: () => (settings: OpenCodeEffectiveSettings) => void;
  /** The cached view while fresh, else one probe; after a failed probe it waits, backing off to five minutes. */
  readonly read: (signal: AbortSignal) => Promise<OpenCodeEffectiveSettings>;
  /** One probe now, whatever the cache holds. */
  readonly refresh: (signal: AbortSignal) => Promise<OpenCodeEffectiveSettings>;
}

interface CatalogCache {
  readonly revision: number;
  settings?: OpenCodeEffectiveSettings;
  observedAt: number;
  failures: number;
  retryAt: number;
  lastError?: unknown;
}

export function createOpenCodeEffectiveSettingsSource(input: {
  readonly revision: () => number;
  readonly probe: (signal: AbortSignal, revision: number) => Promise<OpenCodeEffectiveSettings>;
  readonly now?: () => number;
}): OpenCodeEffectiveSettingsSource {
  const now = input.now ?? Date.now;
  const empty = (): CatalogCache => ({ revision: input.revision(), observedAt: 0, failures: 0, retryAt: 0 });
  let cache = empty();
  // A login or sign-out on any instance retires both the catalog and its retry backoff.
  const current = () => {
    if (cache.revision !== input.revision()) cache = empty();
    return cache;
  };
  const observe = (entry: CatalogCache, settings: OpenCodeEffectiveSettings) => {
    entry.settings = settings;
    entry.observedAt = now();
    entry.failures = 0;
    entry.retryAt = 0;
  };

  /** Each caller's own probe, bounded and ended by its own signal: one caller's abort never ends or prolongs another's. */
  const probe = (signal: AbortSignal) => {
    const entry = current();
    return input.probe(signal, entry.revision).then((read) => {
      observe(entry, read);
      return read;
    }, (error: unknown) => {
      if (!signal.aborted) {
        entry.failures += 1;
        entry.retryAt = now() + Math.min(MAXIMUM_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (entry.failures - 1));
        entry.lastError = error;
      }
      throw error;
    });
  };

  return Object.freeze<OpenCodeEffectiveSettingsSource>({
    current: () => current().settings,
    beginObservation() {
      const entry = current();
      return (next) => observe(entry, next);
    },
    async read(signal) {
      signal.throwIfAborted();
      const { settings, observedAt, retryAt, lastError } = current();
      if (settings && now() - observedAt < FRESH_MS) return settings;
      if (now() < retryAt) {
        if (settings) return settings;
        throw lastError instanceof Error ? lastError : new Error('opencode_settings_unavailable');
      }
      return probe(signal);
    },
    async refresh(signal) {
      signal.throwIfAborted();
      return probe(signal);
    },
  });
}
