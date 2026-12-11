// ------------------------------------------------------------------------------------------------
//                disposeRetry.test.ts - A stop that could not be confirmed stays owed: the next close or dispose stops it again (checklist 7)
// ------------------------------------------------------------------------------------------------
// While the process table cannot be read and the group still answers a probe, close's stop of Claude
// Code's group cannot be confirmed and is reported (the signals themselves still reach the process). The
// process stays registered with the instance and owed to its session, so once the table reads again the
// session's next close, or the instance's dispose, stops the group again. Dispose returns by its own
// deadline whatever it waits on; stops still running then go on, owned, and a group that survives them
// is reported.

import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';

let failing = true;
const execFile = childProcess.execFile;
childProcess.execFile = ((file: string, ...rest: unknown[]) => {
  if (file !== '/bin/ps' || !failing) return Reflect.apply(execFile, childProcess, [file, ...rest]);
  const callback = rest.find((arg) => typeof arg === 'function') as ((error: Error) => void) | undefined;
  process.nextTick(() => callback?.(Object.assign(new Error('spawn /bin/ps EAGAIN'), { code: 'EAGAIN' })));
  return undefined as never;
}) as typeof childProcess.execFile;
const readdir = fsPromises.readdir;
fsPromises.readdir = (async (path: unknown, ...rest: unknown[]) => {
  if (path === '/proc' && failing) throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
  return Reflect.apply(readdir, fsPromises, [path, ...rest]);
}) as typeof fsPromises.readdir;
syncBuiltinESMExports();
const groupTerms: number[] = [];
const unconfirmableGroups = new Set<number>();
const termedAt: { group: number; at: number }[] = [];
const kill = process.kill.bind(process);
process.kill = ((pid: number, signal?: string | number) => {
  if (pid < 0 && signal === 'SIGTERM') {
    groupTerms.push(pid);
    termedAt.push({ group: -pid, at: Date.now() });
  }
  return signal === 0 && failing && unconfirmableGroups.has(-pid) ? true : kill(pid, signal as never);
}) as typeof process.kill;
const { CLAUDE_CODE_SHUTDOWN_MS } = await import('../src/node/session/process.js');
const { launched } = await import('./support/planPeer.js');
const { openRealPeer, until } = await import('./support/realPeer.js');

const UNCONFIRMED = 'claude_code_process_group_termination_unconfirmed';
const reported = (diagnostics: readonly unknown[]) => diagnostics.filter((entry) => (entry as { reasonCode?: string }).reasonCode === UNCONFIRMED).length;

test('a Claude Code group whose stop could not be confirmed is stopped again by the instance\'s dispose, which waits for it', { timeout: 60_000 }, async (t) => {
  const diagnostics: unknown[] = [];
  const { instance, session, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ pause: 20_000 }] },
    { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { interruptGraceMs: 300 } }, true);
  const opened = await session();
  for (const pid of await pids()) unconfirmableGroups.add(pid);
  await opened.close({ reason: 'shutdown' });
  await until(() => reported(diagnostics) === 1, 20_000);
  const before = groupTerms.length;
  failing = false;
  await instance.dispose();
  assert.ok(groupTerms.length > before, 'dispose never stopped the group again');
  assert.equal(reported(diagnostics), 1, 'the second stop was confirmed, so nothing more is reported');
});

test('a stop that failed after close returned stays owed: the session\'s next close stops the group again, within a deadline of its own', { timeout: 60_000 }, async (t) => {
  failing = true;
  const diagnostics: unknown[] = [];
  const { instance, session, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ pause: 20_000 }] },
    { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { interruptGraceMs: 300 } }, true);
  const opened = await session();
  for (const pid of await pids()) unconfirmableGroups.add(pid);
  await opened.close({ reason: 'shutdown' });
  await until(() => reported(diagnostics) === 1, 20_000);
  const before = groupTerms.length;
  failing = false;
  const started = Date.now();
  await opened.close({ reason: 'shutdown' });
  assert.ok(Date.now() - started < 300 + 1_500, 'the second close returns by its own deadline');
  await until(() => groupTerms.length > before, 10_000);
  await instance.dispose();
  assert.equal(reported(diagnostics), 1, 'the second stop was confirmed, so nothing more is reported');
});

test('dispose returns by its own deadline while a group survives every stop; the stops go on owned, the survivor is reported, and a later dispose stops it again', {
  timeout: 90_000 }, async (t) => {
  failing = true;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });
  const diagnostics: unknown[] = [];
  const { instance, session, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ pause: 20_000 }] },
    { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { interruptGraceMs: 300 } }, true);
  await session();
  for (const pid of await pids()) unconfirmableGroups.add(pid);
  // A session's close (300 ms here), then one Claude Code's normal grace and kill, and a second of slack.
  const deadline = 300 + CLAUDE_CODE_SHUTDOWN_MS + 1_000;
  const started = Date.now();
  assert.deepEqual(await instance.dispose(), { cleanup: 'owed' }, 'a stop could not be confirmed: cleanup is owed');
  const took = Date.now() - started;
  assert.ok(took < deadline + 2_000, `dispose returned after ${took} ms; its deadline is ${deadline} ms`);
  // The session's hand-back reports its own unconfirmed stop; dispose's stops, still running, report the survivor after it returned.
  await until(() => reported(diagnostics) >= 2, 40_000);
  const before = groupTerms.length;
  failing = false;
  assert.deepEqual(await instance.dispose(), { cleanup: 'completed' });
  assert.ok(groupTerms.length > before, 'the stop the first dispose could not confirm is owed to the next one');
  assert.equal(reported(diagnostics), 2, 'the later stop was confirmed');
  assert.deepEqual(unhandled, []);
});

test('dispose starts every owed stop at once: a group whose stop failed is stopped again while another session\'s close still waits', { timeout: 60_000 }, async (t) => {
  failing = true;
  const diagnostics: unknown[] = [];
  const { instance, session, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ pause: 20_000 }] },
    { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { interruptGraceMs: 3_000 } }, true);
  const first = await session('claude-owed-session');
  for (const pid of await pids()) unconfirmableGroups.add(pid);
  await first.close({ reason: 'shutdown' });
  await until(() => reported(diagnostics) === 1, 20_000);
  const [owedGroup] = await pids();
  // A second session, open: dispose's close of it takes its whole 3 s deadline while its stop cannot be confirmed either.
  await session('claude-open-session');
  for (const pid of await pids()) unconfirmableGroups.add(pid);
  const started = Date.now();
  const disposing = instance.dispose();
  await until(() => termedAt.some((entry) => entry.group === owedGroup && entry.at >= started), 2_000)
    .catch(() => assert.fail('the owed group got no stop while the other session\'s close was still waiting'));
  failing = false;
  await disposing;
});
