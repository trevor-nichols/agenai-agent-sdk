#!/usr/bin/env node
// ------------------------------------------------------------------------------------------------
//                claude-tee.mjs - Recording wrapper around the real claude executable - Dependencies: Node.js
// ------------------------------------------------------------------------------------------------
// Passed as pathToClaudeCodeExecutable during the recording spike. It starts the executable named by
// CLAUDE_TEE_TARGET with the same arguments and records argv, environment variable NAMES (never
// values), stdin lines and stdout lines to CLAUDE_TEE_LOG. CLAUDE_TEE_KILL_AFTER kills the real
// process after that many stdout lines, to record a crash.

import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const target = process.env.CLAUDE_TEE_TARGET;
const log = process.env.CLAUDE_TEE_LOG;
const killAfter = Number(process.env.CLAUDE_TEE_KILL_AFTER ?? 0);
const killOn = process.env.CLAUDE_TEE_KILL_ON;
if (!target || !log) {
  process.stderr.write('claude-tee: CLAUDE_TEE_TARGET and CLAUDE_TEE_LOG are required\n');
  process.exit(2);
}
const start = Date.now();
const record = (entry) => appendFileSync(log, `${JSON.stringify({ t: Date.now() - start, ...entry })}\n`);
writeFileSync(log, '');
const env = { ...process.env };
for (const name of ['CLAUDE_TEE_TARGET', 'CLAUDE_TEE_LOG', 'CLAUDE_TEE_KILL_AFTER', 'CLAUDE_TEE_KILL_ON']) delete env[name];
record({ kind: 'argv', argv: process.argv.slice(2), envNames: Object.keys(env).sort() });

const child = spawn(target, process.argv.slice(2), { env, stdio: ['pipe', 'pipe', 'pipe'] });
let stderrBytes = 0;
let stdoutLines = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  record({ kind: 'stdin', line });
  child.stdin.write(`${line}\n`);
});
process.stdin.on('end', () => child.stdin.end());
createInterface({ input: child.stdout }).on('line', (line) => {
  record({ kind: 'stdout', line });
  process.stdout.write(`${line}\n`);
  stdoutLines += 1;
  if ((killAfter > 0 && stdoutLines === killAfter) || (killOn && line.includes(killOn) && !child.killed)) {
    record({ kind: 'kill', signal: 'SIGKILL' });
    child.kill('SIGKILL');
  }
});
child.stderr.on('data', (chunk) => {
  stderrBytes += chunk.length;
  process.stderr.write(chunk);
});
child.on('exit', (code, signal) => {
  record({ kind: 'exit', code, signal, stderrBytes });
  process.exitCode = code ?? (signal ? 1 : 0);
  if (signal) process.kill(process.pid, signal);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
