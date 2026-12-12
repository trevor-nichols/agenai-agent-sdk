// ------------------------------------------------------------------------------------------------
//                deadline.test.ts - Bounded waits on Codex end on time in an otherwise idle process - Dependencies: deadline
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const DEADLINE_MODULE = fileURLToPath(new URL('../src/node/deadline.ts', import.meta.url));

/** A Codex that never answers, in a process where nothing else keeps Node running. */
const NEVER_ANSWERED = `
import { withCodexDeadline } from ${JSON.stringify(DEADLINE_MODULE)};
const outcome = await withCodexDeadline(50, (signal) => new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
})).then(() => 'answered', (error) => error.name);
process.stdout.write(outcome);
`;

test('a bounded wait on a Codex that never answers ends at its deadline even when nothing else keeps Node running', async () => {
  const result = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
    const child = execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', NEVER_ANSWERED],
      { timeout: 10_000 }, (error, stdout) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : null) : 0, stdout }));
    child.stdin?.end();
  });
  assert.deepEqual(result, { code: 0, stdout: 'TimeoutError' });
});

test('every bounded wait on Codex goes through the deadline that keeps Node running', async () => {
  const sources = fileURLToPath(new URL('../src/', import.meta.url));
  const bypassing: string[] = [];
  for (const entry of await readdir(sources, { recursive: true })) {
    if (!entry.endsWith('.ts')) continue;
    const code = (await readFile(join(sources, entry), 'utf8')).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, '');
    if (code.includes('AbortSignal.timeout(')) bypassing.push(entry);
  }
  assert.deepEqual(bypassing, []);
});
