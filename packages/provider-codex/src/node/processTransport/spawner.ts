// ------------------------------------------------------------------------------------------------
//                spawner.ts - Codex app-server as the leader of its own POSIX process group - Dependencies: contracts
// ------------------------------------------------------------------------------------------------

import { ChildProcess, spawn } from 'node:child_process';

import type { CodexAppServerProcess, CodexAppServerProcessSpawnOptions } from './contracts.js';

// ------------------------------------------------------------------------------------------------
//                Spawner
// ------------------------------------------------------------------------------------------------

/**
 * Codex runs exactly as launched, detached into a process group it leads, so `kill` reaches every tool
 * process Codex started and `groupAlive` says whether any of them still runs.
 */
export function defaultCodexProcessSpawner(
  binaryPath: string,
  args: readonly string[],
  options: CodexAppServerProcessSpawnOptions,
): CodexAppServerProcess {
  const child = spawn(binaryPath, [...args], {
    cwd: options.cwd, env: options.env, stdio: options.stdio, windowsHide: options.windowsHide, detached: true,
  });
  const pid = child.pid;
  let exited = false;
  let groupGone = pid === undefined;
  child.once('exit', () => { exited = true; });
  child.once('error', () => { exited = true; });

  function signalGroup(signal: NodeJS.Signals | 0): boolean {
    if (groupGone) return false;
    try {
      return process.kill(-pid!, signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') {
        // Once the group is empty, its number no longer belongs to this Codex.
        groupGone = true;
        return false;
      }
      // Darwin can return EPERM when the only remaining members are zombies.
      if (process.platform !== 'darwin' || code !== 'EPERM') throw error;
      if (exited) return false;
      return signal === 0 || ChildProcess.prototype.kill.call(child, signal);
    }
  }

  return Object.assign(child, {
    kill: (signal: NodeJS.Signals = 'SIGTERM') => signalGroup(signal),
    groupAlive: () => signalGroup(0),
  }) as CodexAppServerProcess;
}
