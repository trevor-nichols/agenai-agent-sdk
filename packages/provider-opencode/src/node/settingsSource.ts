// ------------------------------------------------------------------------------------------------
//                settingsSource.ts - The instance's newest view of OpenCode's catalogs, probed lightly
// ------------------------------------------------------------------------------------------------

import type { OpenCodeEffectiveSettings } from './effectiveSettings.js';

const FRESH_MS = 5 * 60 * 1_000;
const FIRST_BACKOFF_MS = 30 * 1_000;
const MAXIMUM_BACKOFF_MS = 5 * 60 * 1_000;

export interface OpenCodeEffectiveSettingsSource {
  readonly current: () => OpenCodeEffectiveSettings | undefined;
  /** A session's running OpenCode reported its catalogs; the newest report wins. */
  readonly observe: (settings: OpenCodeEffectiveSettings) => void;
  /** The cached view while fresh, else one probe; after a failed probe it waits, backing off to five minutes. */
  readonly read: (signal: AbortSignal) => Promise<OpenCodeEffectiveSettings>;
  /** One probe now, whatever the cache holds. */
  readonly refresh: (signal: AbortSignal) => Promise<OpenCodeEffectiveSettings>;
  /** OpenCode changed (a login saved an account): the next read probes again. */
  readonly invalidate: () => void;
}

export function createOpenCodeEffectiveSettingsSource(input: {
  readonly probe: (signal: AbortSignal) => Promise<OpenCodeEffectiveSettings>;
  readonly now?: () => number;
}): OpenCodeEffectiveSettingsSource {
  const now = input.now ?? Date.now;
  let settings: OpenCodeEffectiveSettings | undefined;
  let observedAt = 0;
  let failures = 0;
  let retryAt = 0;
  let lastError: unknown;

  /** Each caller's own probe, bounded and ended by its own signal: one caller's abort never ends or prolongs another's. */
  const probe = (signal: AbortSignal) =>
    input.probe(signal).then((read) => {
      settings = read;
      observedAt = now();
      failures = 0;
      retryAt = 0;
      return read;
    }, (error: unknown) => {
      if (!signal.aborted) {
        failures += 1;
        retryAt = now() + Math.min(MAXIMUM_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (failures - 1));
        lastError = error;
      }
      throw error;
    });

  return Object.freeze<OpenCodeEffectiveSettingsSource>({
    current: () => settings,
    observe(next) {
      settings = next;
      observedAt = now();
      failures = 0;
      retryAt = 0;
    },
    async read(signal) {
      signal.throwIfAborted();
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
    invalidate() {
      observedAt = 0;
      retryAt = 0;
    },
  });
}
