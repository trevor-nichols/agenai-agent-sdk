// ------------------------------------------------------------------------------------------------
//                ownership.ts - Process-wide authority over Grok's native sign-in home
// ------------------------------------------------------------------------------------------------

import { readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { startAuthenticationCommand, type GrokBuildAuthenticationOptions } from './command.js';
import { probeGrokBuildAccount, type GrokBuildAccount } from './state.js';

const activeHomes = new Map<string, symbol>();

function canonicalPath(path: string, seen = new Set<string>()): string {
  try { return realpathSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path || seen.has(path)) throw error;
    seen.add(path);
    let target: string;
    try { target = readlinkSync(path); }
    catch (linkError) {
      if (!['ENOENT', 'EINVAL', 'ENOTDIR'].includes((linkError as NodeJS.ErrnoException).code ?? '')) throw linkError;
      return join(canonicalPath(dirname(path), seen), basename(path));
    }
    return canonicalPath(resolve(dirname(path), target), seen);
  }
}

function homeKeys(home: string): string[] {
  const path = canonicalPath(home);
  const keys = [`path:${path}`];
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    keys.push(`directory:${dev}:${ino}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return keys;
}

export function createGrokBuildAccountOwner(options: GrokBuildAuthenticationOptions) {
  const home = resolve(options.cwd, options.env.GROK_HOME ?? join(options.env.HOME ?? homedir(), '.grok'));
  const read = (ownerSignal?: AbortSignal, callerSignal?: AbortSignal) => probeGrokBuildAccount(options, ownerSignal, callerSignal);
  return Object.freeze({
    read,
    claim() {
      const keys = homeKeys(home);
      if (keys.some((key) => activeHomes.has(key))) return undefined;
      const token = Symbol();
      for (const key of keys) activeHomes.set(key, token);
      const requireOwner = () => {
        if (keys.some((key) => activeHomes.get(key) !== token)) throw new Error('Grok sign-in authority is no longer held.');
      };
      return Object.freeze({
        read(ownerSignal?: AbortSignal) { requireOwner(); return read(ownerSignal); },
        login(deviceCode: boolean, signal: AbortSignal, output: Parameters<typeof startAuthenticationCommand>[3]) {
          requireOwner();
          return startAuthenticationCommand(options, deviceCode ? ['login', '--device-auth'] : ['login'], signal, output);
        },
        logout(signal: AbortSignal) {
          requireOwner();
          return startAuthenticationCommand(options, ['logout'], signal);
        },
        cancel(abort: (reason?: unknown) => void, reason?: unknown) { requireOwner(); abort(reason); },
        compare(before: GrokBuildAccount, after: GrokBuildAccount): 'signed_in' | 'unchanged' | 'unknown' {
          requireOwner();
          if (after.status === 'signed_in' && before.status === 'signed_out') return 'signed_in';
          if (after.status === 'signed_out' && before.status === 'signed_out') return 'unchanged';
          if (before.status === 'signed_in' && after.status === 'signed_in' && before.identity && after.identity) {
            return before.identity === after.identity ? 'unchanged' : 'signed_in';
          }
          return 'unknown';
        },
        release() { for (const key of keys) if (activeHomes.get(key) === token) activeHomes.delete(key); },
      });
    },
  });
}

export type GrokBuildAccountOwnership = NonNullable<ReturnType<ReturnType<typeof createGrokBuildAccountOwner>['claim']>>;
