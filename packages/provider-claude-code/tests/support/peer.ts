// ------------------------------------------------------------------------------------------------
//                peer.ts - A recorded Claude Code CLI peer for the real SDK, with process facts
// ------------------------------------------------------------------------------------------------
// Replays a recorded stream-json session like Claude Code writes it, records its own PID, can hold its
// initialize reply for a while, and can start a shell child with a `sleep` grandchild in its own group,
// so tests can observe which processes outlive an opening or a close.

import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface ClaudeCodePeerBehavior {
  readonly frames: readonly Readonly<{ direction: 'stdin' | 'stdout'; frame: unknown }>[];
  readonly initializeDelayMs?: number;
  /** `ignores-term`: the shell and its grandchild ignore SIGTERM, so only SIGKILL ends them. */
  readonly descendants?: boolean | 'ignores-term';
  /** Raw stderr writes at startup, base64-encoded so any bytes can be written. */
  readonly stderr?: readonly string[];
}

const SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const dir = process.env.CLAUDE_PEER_DIR;
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.328 (Claude Code)\n'); process.exit(0); }
if (args[0] === '--help') { process.stdout.write('  --permission-mode <mode>  (choices: "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan")\n'); process.exit(0); }
if (args[0] === 'auth') { process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro' }) + '\n'); process.exit(0); }
const behavior = JSON.parse(fs.readFileSync(path.join(dir, 'behavior.json'), 'utf8'));
fs.writeFileSync(path.join(dir, 'pid'), String(process.pid));
fs.writeFileSync(path.join(dir, 'launch.json'), JSON.stringify({ script: process.argv[1], argv: process.argv.slice(2),
  env: Object.entries(process.env), cwd: process.cwd(), ppid: process.ppid }));
for (const chunk of behavior.stderr ?? []) fs.writeSync(2, Buffer.from(chunk, 'base64'));
if (behavior.descendants) {
  const ignore = behavior.descendants === 'ignores-term' ? 'trap "" TERM; ' : '';
  const shell = spawn('/bin/sh', ['-c', ignore + 'sleep 300 & echo $! > "' + path.join(dir, 'grandchild') + '"; wait'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'child'), String(shell.pid));
  shell.unref();
}
const ids = new Map();
const rewrite = (value) => {
  if (typeof value === 'string') return ids.get(value) ?? value;
  if (Array.isArray(value)) return value.map(rewrite);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, rewrite(entry)]));
  return value;
};
const lines = [];
let waiting;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (waiting) { const resolve = waiting; waiting = undefined; resolve(line); } else lines.push(line);
});
process.stdin.on('end', () => { if (waiting) waiting(undefined); process.exit(0); });
const nextLine = () => lines.length ? Promise.resolve(lines.shift()) : new Promise((resolve) => { waiting = resolve; });
const learn = (recorded, live) => {
  if (!recorded || !live || typeof recorded !== 'object') return;
  if (recorded.request_id && live.request_id) ids.set(recorded.request_id, live.request_id);
  if (recorded.uuid && live.uuid) ids.set(recorded.uuid, live.uuid);
  if (recorded.request && live.request) learn(recorded.request, live.request);
};
(async () => {
  let initialized = false;
  for (const entry of behavior.frames) {
    if (entry.direction === 'stdin') {
      const line = await nextLine();
      if (line === undefined) return;
      try { learn(entry.frame, JSON.parse(line)); } catch {}
      continue;
    }
    if (!initialized && entry.frame.type === 'control_response') {
      initialized = true;
      await new Promise((resolve) => setTimeout(resolve, behavior.initializeDelayMs ?? 0));
    }
    process.stdout.write(JSON.stringify(rewrite(entry.frame)) + '\n');
  }
})();
`;

export async function writeClaudeCodePeer(directory: string, behavior: ClaudeCodePeerBehavior)
  : Promise<Readonly<{ path: string; environment: Readonly<Record<string, string>> }>> {
  await writeFile(join(directory, 'behavior.json'), JSON.stringify(behavior));
  const path = join(directory, 'claude');
  await writeFile(path, `#!/usr/bin/env node\n${SCRIPT}`);
  await chmod(path, 0o755);
  return { path, environment: { CLAUDE_PEER_DIR: directory } };
}

export interface ClaudeCodePeerLaunch {
  readonly script: string;
  readonly argv: readonly string[];
  readonly env: readonly (readonly [string, string])[];
  readonly cwd: string;
  readonly ppid: number;
}

export async function readPeerLaunch(directory: string): Promise<ClaudeCodePeerLaunch> {
  return JSON.parse(await readFile(join(directory, 'launch.json'), 'utf8')) as ClaudeCodePeerLaunch;
}

export async function readPeerPid(directory: string, name: 'pid' | 'child' | 'grandchild'): Promise<number | undefined> {
  try {
    const value = Number((await readFile(join(directory, name), 'utf8')).trim());
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export async function recordedCliFrames(name: string): Promise<ClaudeCodePeerBehavior['frames']> {
  const file = new URL(`../../fixtures/claude-code-2.1.328/cli/${name}.json`, import.meta.url);
  return (JSON.parse(await readFile(file, 'utf8')) as { frames: ClaudeCodePeerBehavior['frames'] }).frames;
}
