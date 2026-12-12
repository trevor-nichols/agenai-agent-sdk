// ------------------------------------------------------------------------------------------------
//                shorterFinals.test.ts - Review 33 A P2s: a shorter final keeps its native details; past the kept opening it is said
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

const event = (type: string, data: Readonly<Record<string, unknown>>, id?: string) => ({ event: { type, data, ...(id ? { id } : {}) } });
const streamed = (events: readonly AgentEvent[], streamKind: string) => ofType(events, 'content.delta')
  .filter(({ payload }) => payload.streamKind === streamKind).map(({ payload }) => payload.delta).join('');

test('a final command result shorter than what streamed adds no text, while its exit still reaches the item', async () => {
  const identity = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_command', id: 'call_command' };
  const shell = 'sh_shorter_final';
  const result = (text: string, metadata: Readonly<Record<string, unknown>>, id: string) => event('session.tool.success', {
    ...identity, content: [{ type: 'text', text }], executed: true, metadata }, id);
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    event('session.tool.input.started', { ...identity, name: 'shell' }),
    event('session.tool.called', { ...identity, input: { command: 'printf result' }, executed: true }),
    event('shell.created', { info: { id: shell, status: 'running', command: 'printf result', cwd: '/srv/agenai/workspace/tools',
      shell: '/bin/sh', file: '/tmp/shorter.out', metadata: { sessionID: OPENCODE_TEST_SESSION }, time: { started: 100 } } }),
    result('first\nsecond\n', { status: 'running', shellID: shell }, 'evt_live'),
    result('first\n', { exit: 2, shellID: shell }, 'evt_final'),
    event('shell.exited', { id: shell, exit: 0, status: 'exited' }),
  ])] });
  try {
    const all = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Observe'));
    const completed = ofType(all, 'item.completed').find(({ payload }) => payload.itemKind === 'command_execution')?.payload;
    assert.deepEqual({ text: streamed(all, 'command_output'), status: completed?.status,
      exit: completed?.itemKind === 'command_execution' ? completed.details?.exitCode : undefined },
    { text: 'first\nsecond\n', status: 'failed', exit: 2 });
  } finally {
    await harness.dispose();
  }
});

test('a shorter ended text past the kept first mebibyte, ending within the last 4,096 characters streamed, adds no text and no warning', async () => {
  const data = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_tail_final', ordinal: 0 };
  const blocks = Array.from({ length: 144 }, () => '0123456789abcdef\n'.repeat(512));
  const text = blocks.join('');
  const shorter = text.slice(0, text.length - 1_000);
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    event('session.text.started', data), ...blocks.map((delta) => event('session.text.delta', { ...data, delta })),
    event('session.text.ended', { ...data, text: shorter }),
  ])] });
  try {
    const all = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Observe'));
    const warned = ofType(all, 'runtime.warning').filter(({ payload }) => payload.code === 'opencode_ended_text_unverified');
    const published = streamed(all, 'assistant_text');
    assert.deepEqual({ warned: warned.length, length: published.length, once: published === text }, { warned: 0, length: text.length, once: true });
  } finally {
    await harness.dispose();
  }
});

test('a shorter ended text ending past the kept first mebibyte is published whole, with a warning that says why', async () => {
  const data = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_large_final', ordinal: 0 };
  const blocks = Array.from({ length: 144 }, () => '0123456789abcdef\n'.repeat(512));
  const text = blocks.join('');
  const shorter = text.slice(0, 1_048_576 + 123);
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    event('session.text.started', data), ...blocks.map((delta) => event('session.text.delta', { ...data, delta })),
    event('session.text.ended', { ...data, text: shorter }),
  ])] });
  try {
    const all = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Observe'));
    const warned = ofType(all, 'runtime.warning').filter(({ payload }) => payload.code === 'opencode_ended_text_unverified');
    assert.deepEqual({ warned: warned.length, seen: streamed(all, 'assistant_text') === text + shorter }, { warned: 1, seen: true });
  } finally {
    await harness.dispose();
  }
});
