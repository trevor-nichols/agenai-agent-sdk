// ------------------------------------------------------------------------------------------------
//                stderrBound.test.ts - The held-stderr bound drops published units only; the matcher reads every byte (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { OPENCODE_STDERR_HELD_BYTES, startOpenCodeProcess } from '../src/node/nativeProcess.js';
import { until } from './support/harness.js';

const TOKEN = 'docs-token-value-0123';
const ROOM = 100;

/**
 * OpenCode's stderr in exactly these chunks, the first `during` of them while the configuration read is held, the rest
 * after it answered; what reaches the application, and what the provider counted as left out.
 */
async function forwarded(during: readonly string[], after: readonly string[] = [], declared: readonly string[] = [TOKEN]) {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), pid: 0, kill: () => true });
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), declared,
    { refreshWaitMs: 60_000 });
  const written: string[] = [];
  const withheld: number[] = [];
  const read = Promise.withResolvers<void>();
  guard.refreshing(read.promise);
  const opencode = startOpenCodeProcess({ command: 'scripted-opencode', args: [], cwd: process.cwd(), env: {}, startTimeoutMs: 60_000, credentials: guard,
    stderr: (chunk) => { written.push(Buffer.from(chunk).toString('utf8')); }, onStderrWithheld: (bytes) => withheld.push(bytes),
    spawner: () => child as never });
  child.stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:4096\n'));
  await opencode.listening;
  for (const chunk of during) child.stderr.emit('data', Buffer.from(chunk));
  read.resolve();
  await until(() => written.join('').length >= (during[0]?.length ?? 0), 'the held stderr is released');
  await new Promise((resolve) => setImmediate(resolve));
  for (const chunk of after) child.stderr.emit('data', Buffer.from(chunk));
  child.stderr.emit('close');
  child.emit('exit', 0, null);
  await opencode.exited;
  await new Promise((resolve) => setImmediate(resolve));
  return { text: written.join(''), withheld };
}

const filler = (character: string, bytes: number) => character.repeat(bytes);

test('a credential across the held bound is judged whole: replaced whether the cut falls inside its chunk or between its chunks, '
  + 'and whether its beginning or its rest is left out', { timeout: 30_000 }, async () => {
  const head = filler('a', OPENCODE_STDERR_HELD_BYTES - ROOM);
  const leftOut = (chunks: readonly string[]) => chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk), 0);

  const crossing = `${filler('y', ROOM - 10)} ${TOKEN} tail\n`;
  const whole = await forwarded([head, crossing], ['after\n']);
  assert.ok(whole.text.startsWith(head));
  assert.equal(whole.text.slice(head.length), 'after\n', 'the chunk the bound cuts is left out whole');
  assert.deepEqual(whole.withheld, [leftOut([crossing])]);

  const beginning = `${filler('y', ROOM - 2 - 'docs-tok'.length)}docs-tok`;
  const split = await forwarded([head, beginning, 'en-value-0123 middle\n', 'more\n'], ['after\n']);
  assert.ok(split.text.startsWith(head));
  assert.equal(split.text.slice(head.length), `${filler('y', ROOM - 2 - 'docs-tok'.length)}[REDACTED]after\n`, 'its published beginning is replaced');
  assert.deepEqual(split.withheld, [leftOut(['en-value-0123 middle\n', 'more\n'])]);

  const late = await forwarded([head, filler('y', ROOM - 2), 'x docs-token-va'], ['lue-0123 tail\n']);
  assert.ok(late.text.startsWith(head));
  assert.equal(late.text.slice(head.length), `${filler('y', ROOM - 2)}[REDACTED] tail\n`, 'its rest, after the text left out, is replaced');
});

test('ordinary text whose run diverges inside the text left out stays ordinary: the cut is not the end of a value', { timeout: 30_000 }, async () => {
  const head = filler('a', OPENCODE_STDERR_HELD_BYTES - ROOM);
  const run = `${filler('y', ROOM - 2 - 'docs-token-va'.length)}docs-token-va`;
  const diverging = await forwarded([head, run, 'riable is unset\n'], ['after\n']);
  assert.ok(diverging.text.startsWith(head));
  assert.equal(diverging.text.slice(head.length), `${run}after\n`, 'the run published before the cut is ordinary text');
});

test('the text left out never joins two pieces into a published credential: a beginning kept before the cut and its rest after '
  + 'it are matched as published, and replaced as one', { timeout: 30_000 }, async () => {
  const credential = 'sk-proj-credential-value-0123456789abcdef';
  const held = `${'x'.repeat(OPENCODE_STDERR_HELD_BYTES - 20)}${credential.slice(0, 20)}zz\n`;
  // As a pipe delivers it, in 64 KiB pieces: the first 1 MiB is kept, `zz\n` left out.
  const pieces = Array.from({ length: Math.ceil(held.length / 65_536) }, (_, index) => held.slice(index * 65_536, (index + 1) * 65_536));
  const joined = await forwarded(pieces, [`${credential.slice(20)} after\n`], [credential]);
  assert.deepEqual(joined.withheld, [3]);
  assert.equal(joined.text, `${'x'.repeat(OPENCODE_STDERR_HELD_BYTES - 20)}[REDACTED] after\n`);
});
