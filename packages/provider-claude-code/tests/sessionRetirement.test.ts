// ------------------------------------------------------------------------------------------------
//                sessionRetirement.test.ts - A process group close cannot confirm ended is reported, never taken as gone (checklist 7)
// ------------------------------------------------------------------------------------------------
// With the process table unreadable (ps and /proc failing, as under load) and the group still answering
// a probe (as a member the provider may not signal does), the provider still signals each group it owns
// but cannot confirm it ended: the session's close, and a launch the SDK makes after close finished,
// report it rather than resolve as if every Claude Code process were gone.

import childProcess from 'node:child_process';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';

const execFile = childProcess.execFile;
childProcess.execFile = ((file: string, ...rest: unknown[]) => {
  if (file !== '/bin/ps') return Reflect.apply(execFile, childProcess, [file, ...rest]);
  const callback = rest.find((arg) => typeof arg === 'function') as ((error: Error) => void) | undefined;
  process.nextTick(() => callback?.(Object.assign(new Error('spawn /bin/ps EAGAIN'), { code: 'EAGAIN' })));
  return undefined as never;
}) as typeof childProcess.execFile;
const readdir = fsPromises.readdir;
fsPromises.readdir = (async (path: unknown, ...rest: unknown[]) => {
  if (path === '/proc') throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
  return Reflect.apply(readdir, fsPromises, [path, ...rest]);
}) as typeof fsPromises.readdir;
syncBuiltinESMExports();
const kill = process.kill.bind(process);
process.kill = ((pid: number, signal?: string | number) => (pid < 0 && signal === 0 ? true : kill(pid, signal as never))) as typeof process.kill;
const { launched } = await import('./support/planPeer.js');
const { openRealPeer, until } = await import('./support/realPeer.js');

const UNCONFIRMED = 'claude_code_process_group_termination_unconfirmed';
const reasons = (diagnostics: readonly unknown[]) => diagnostics.map((entry) => (entry as { reasonCode?: string }).reasonCode);

test('a Claude Code process group the session\'s close cannot confirm ended is reported', { timeout: 60_000 }, async (t) => {
  const diagnostics: unknown[] = [];
  // Claude Code stays up after its input ends, so close has a live group to end.
  const { session } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ pause: 20_000 }] },
    { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { interruptGraceMs: 300 } }, true);
  const opened = await session();
  await opened.close({ reason: 'shutdown' });
  // Close returns within its deadline; the group's end, with Claude Code's normal grace, settles after it and is reported then.
  await until(() => reasons(diagnostics).includes(UNCONFIRMED), 20_000);
});

test('a launch the SDK makes after close finished is ended, and reported when its end cannot be confirmed', { timeout: 60_000 }, async (t) => {
  const real = await import('@anthropic-ai/claude-agent-sdk') as unknown as Record<string, unknown> & { startup: (input: unknown) => Promise<unknown> };
  let spawn: ((options: Record<string, unknown>) => { exitCode: number | null; signalCode: string | null }) | undefined;
  const sdk = { ...real, startup: (input: { options: { spawnClaudeCodeProcess: typeof spawn } }) => {
    spawn = input.options.spawnClaudeCodeProcess;
    return real.startup(input);
  } };
  const diagnostics: unknown[] = [];
  const { session, directory } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [] },
    { sdk: async () => sdk as never, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { interruptGraceMs: 300 } }, true);
  const opened = await session();
  await opened.close({ reason: 'shutdown' });
  // Once close's own retirement has settled (its group is reported too), a launch comes after it.
  await until(() => reasons(diagnostics).includes(UNCONFIRMED), 20_000);
  const before = reasons(diagnostics).filter((reason) => reason === UNCONFIRMED).length;
  const late = spawn!({ command: process.execPath, args: ['-e', 'setTimeout(() => undefined, 30000)'], env: { PATH: process.env.PATH, HOME: directory, CLAUDE_CONFIG_DIR: `${directory}/.claude` },
    signal: new AbortController().signal });
  await until(() => late.exitCode !== null || late.signalCode !== null, 15_000);
  await until(() => reasons(diagnostics).filter((reason) => reason === UNCONFIRMED).length > before, 20_000);
});
