// ------------------------------------------------------------------------------------------------
//                learning.ts - Holding a learning read open: Claude's report read, or a configuration file
// ------------------------------------------------------------------------------------------------

import { promises } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const UNSETTLED = 'claude_code_credentials_unsettled';
export const TEXT = [{ type: 'text', text: 'Name the capital.' }] as const;

export const until = async (ready: () => boolean, limit = 5_000) => {
  for (const started = Date.now(); !ready(); await delay(5)) if (Date.now() - started > limit) throw new Error('timed out');
};

/** A gate on Claude's report read (the scripted SDK's `holdReads`): while armed, reads wait until released. */
export function gate(armed = false) {
  let release = () => undefined as void;
  let opened = new Promise<void>((resolve) => { release = resolve; });
  return {
    holdReads: (action: string) => (armed && action === 'getSettings' ? opened : undefined),
    arm: () => { armed = true; opened = new Promise<void>((resolve) => { release = resolve; }); },
    release: () => { armed = false; release(); },
  };
}

/**
 * A settings file Claude Code reads that answers only once written: it is there from the start (so a reader that looks first
 * finds it), each open or read of it waits until it is answered, as a slow mount would, and later ones read what was written. It
 * is always answered before `body` ends.
 */
export async function withSlowSettings(path: string, body: (answer: (settings: object) => Promise<void>) => Promise<void>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '{}');
  const held = ['open', 'readFile'] as const;
  const originals = held.map((name) => [name, promises[name]] as const);
  let answered = false;
  let release!: () => void;
  const written = new Promise<void>((resolve) => { release = resolve; });
  for (const [name, original] of originals) {
    (promises as Record<string, unknown>)[name] = async function (this: unknown, ...args: unknown[]) {
      if (!answered && resolve(String(args[0])) === resolve(path)) await written;
      return Reflect.apply(original as (...args: unknown[]) => unknown, this, args);
    };
  }
  syncBuiltinESMExports();
  const answer = async (settings: object) => {
    if (answered) return;
    await writeFile(path, JSON.stringify(settings));
    answered = true;
    release();
  };
  try {
    await body(answer);
  } finally {
    await answer({});
    for (const [name, original] of originals) (promises as Record<string, unknown>)[name] = original;
    syncBuiltinESMExports();
  }
}
