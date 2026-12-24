import assert from 'node:assert/strict';
import test from 'node:test';
import { privateDisplay } from '../display.js';

const challenge = { verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGHI' };

test('an 80-column terminal clears the whole alternate screen on retirement, even after resizing', async () => {
  const writes: string[] = [];
  const terminal = { isTTY: true, columns: 80, rows: 24, write: (text: string) => writes.push(text) };
  const show = privateDisplay(terminal);
  const controller = new AbortController();
  await show(challenge, controller.signal);
  assert(writes[0]?.startsWith('\x1b[?1049h'));
  assert(writes[0]?.endsWith('\r\n' + challenge.userCode));
  terminal.columns = 12;
  controller.abort();
  assert.equal(writes[1], '\x1b[2J\x1b[H\x1b[?1049l');
  await assert.rejects(show(challenge, controller.signal));
  assert.equal(writes.length, 2);
});

test('narrow, redirected or shrunken displays never receive a code', async () => {
  const terminal = { isTTY: true, columns: 32, rows: 24, write: () => assert.fail() };
  assert.throws(() => privateDisplay(terminal));
  terminal.columns = 80;
  assert.throws(() => privateDisplay({ ...terminal, isTTY: false }));
  const show = privateDisplay(terminal);
  terminal.rows = 1;
  await assert.rejects(show(challenge, new AbortController().signal));
});
