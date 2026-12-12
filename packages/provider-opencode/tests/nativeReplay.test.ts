// ------------------------------------------------------------------------------------------------
//                nativeReplay.test.ts - Review 32 A P1-3 and a P2: an event OpenCode sends again is taken once, an older result never moves output back, a shorter final by position (item 4)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, ofType, openCodeSyntheticTurn, openCodeTurn, runOpenCodeTurn } from './support/harness.js';

type Wire = Readonly<{ event: Readonly<{ type: string; id?: string; data: Readonly<Record<string, unknown>> }> }>;

async function streamed(events: readonly Wire[], streamKind: string): Promise<string[]> {
  const harness = await createOpenCodeHarness({ events: [events] } as never);
  try {
    const all = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('replay'));
    return ofType(all, 'content.delta').filter(({ payload }) => payload.streamKind === streamKind).map(({ payload }) => payload.delta as string);
  } finally {
    await harness.dispose();
  }
}

test('review 32 A P1-3: a delta OpenCode sends again under its native event ID is published once', { timeout: 15_000 }, async () => {
  const recording = readOpenCodeRecording('model-variant') as unknown as Wire[];
  const index = recording.findIndex(({ event }) => event.type === 'session.text.delta' && typeof event.data.delta === 'string' && event.data.delta.trim() !== '');
  const replayed = [...recording.slice(0, index + 1), recording[index]!, ...recording.slice(index + 1)];
  const [once, twice] = [(await streamed(recording, 'assistant_text')).join(''), (await streamed(replayed, 'assistant_text')).join('')];
  assert.deepEqual({ once, twice }, { once: 'Hi again!', twice: 'Hi again!' });
});

const call = { id: 'call_resend', assistantMessageID: 'msg_resend', sessionID: OPENCODE_TEST_SESSION };
const wire = (type: string, data: Readonly<Record<string, unknown>>, id?: string): Wire => ({ event: { type, data, ...(id ? { id } : {}) } });
const result = (text: string, id: string) => wire('session.tool.success', { ...call, content: [{ type: 'text', text }], executed: true,
  metadata: { status: 'running', shellID: 'sh_resend' } }, id);
const command = (results: readonly Wire[]) => openCodeSyntheticTurn([
  wire('session.tool.input.started', { ...call, name: 'shell' }),
  wire('session.tool.called', { ...call, input: { command: 'printf status' }, executed: true }),
  wire('shell.created', { info: { id: 'sh_resend', cwd: '/srv/agenai/workspace', command: 'printf status', shell: '/bin/sh', file: '/tmp/replay.out',
    status: 'running', metadata: { sessionID: OPENCODE_TEST_SESSION }, time: { started: 1_000 } } }),
  ...results,
  wire('shell.exited', { id: 'sh_resend', exit: 0, status: 'exited' }),
] as never) as unknown as Wire[];

for (const [named, again] of [['under its own event ID', 'evt_result_first'], ['under a new event ID', 'evt_result_first_again']] as const) {
  test(`review 32 A P1-3: a running command's older result, sent again ${named}, never moves its output back`, { timeout: 15_000 }, async () => {
    const results = [result('first\n', 'evt_result_first'), result('first\nsecond\n', 'evt_result_second'), result('first\n', again),
      result('first\nsecond\nlast\n', 'evt_result_last')];
    assert.deepEqual(await streamed(command(results), 'command_output'), ['first\n', 'second\n', 'last\n']);
  });
}

test('review 32 A P2: an ended text shorter than what streamed, ending before its last 4,096 characters, is carried and published once', { timeout: 15_000 }, async () => {
  const data = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_short_final', ordinal: 0 };
  const prefix = 'start '.repeat(50);
  const text = prefix + 'next line\n'.repeat(600);
  const events = openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data } },
    { event: { type: 'session.text.delta', data: { ...data, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...data, text: prefix } } },
  ] as never) as unknown as Wire[];
  const published = (await streamed(events, 'assistant_text')).join('');
  assert.deepEqual({ length: published.length, same: published === text }, { length: text.length, same: true });
});
