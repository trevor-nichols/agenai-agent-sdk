// ------------------------------------------------------------------------------------------------
//                timers.ts - The timers the provider's own code starts while a test runs, and those still live after
// ------------------------------------------------------------------------------------------------

import { createHook } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const SOURCE_DIRECTORY = fileURLToPath(new URL('../../src/node/', import.meta.url));
const SOURCES = [SOURCE_DIRECTORY, join(realpathSync(SOURCE_DIRECTORY), '/')];
/** Node's own `fetch` keeps its process-wide connection pool's timers; the provider never creates or holds that pool. */
const NODE_FETCH = 'node:internal/deps/undici/';

/**
 * Every timer the provider's own code starts while `run` runs (and `settleMs` after), by the provider frame that started it;
 * those still live after, read off each timer itself (Node marks one `_destroyed` as it is cleared or fires, while its
 * `destroy` hook may come late). `run` sees the timers started so far, to wait for one.
 */
export async function timersDuring(run: (started: readonly string[]) => Promise<void>, settleMs = 50) {
  const started: string[] = [];
  const live = new Map<number, Readonly<{ frame: string; timer: { _destroyed?: boolean } }>>();
  const hook = createHook({
    init(id, type, _trigger, resource) {
      if (type !== 'Timeout') return;
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 60;
      const frames = new Error().stack?.split('\n') ?? [];
      Error.stackTraceLimit = limit;
      const at = frames.findIndex((line) => SOURCES.some((source) => line.includes(source)));
      const frame = frames[at]?.trim();
      if (frame === undefined || frames.slice(0, at).some((line) => line.includes(NODE_FETCH))) return;
      started.push(frame);
      live.set(id, { frame, timer: resource as { _destroyed?: boolean } });
    },
    destroy(id) { live.delete(id); },
  }).enable();
  try {
    await run(started);
    await delay(settleMs);
    return { started, live: [...live.values()].filter(({ timer }) => timer._destroyed !== true).map(({ frame }) => frame) };
  } finally {
    hook.disable();
  }
}

export const startedIn = (frames: readonly string[], file: string) => frames.some((frame) => frame.includes(file));
