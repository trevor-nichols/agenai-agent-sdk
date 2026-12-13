// ------------------------------------------------------------------------------------------------
//                unansweredSettings.test.ts - A setting write OpenCode applied but never answered is still put back (round 21 A, item 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeHarness, type OpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn, until } from './support/harness.js';

const writes = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && /\/(agent|prompt)$/u.test(String(entry.path)))
  .map((entry) => [String(entry.path).replace(`/api/session/${OPENCODE_TEST_SESSION}/`, ''), entry.body?.agent ?? null]);

/**
 * A `fetch` that sends each request to OpenCode at once, so OpenCode applies it, but hands the provider OpenCode's answer
 * to the first switch to `agent` only 1.5 s later, whatever the provider's own deadline or abort.
 */
function holding(agent: string) {
  const state = { answered: false };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const held = !state.answered && init?.method === 'POST' && new URL(String(url)).pathname.endsWith('/agent')
      && (JSON.parse(String(init.body ?? '{}')) as { agent?: string }).agent === agent;
    if (!held) return globalThis.fetch(url, init);
    const { signal: _signal, ...unsignalled } = init!;
    const response = await globalThis.fetch(url, unsignalled);
    state.answered = true;
    await delay(1_500);
    return response;
  };
  return { fetch, state };
}

const turns = (count: number) => [Array.from({ length: count }, (_, index) => openCodeSyntheticTurn([], `msg_unanswered_${index}`)).flat()];

/** Runs a turn to its end, however it ends. */
async function drained(outputs: AsyncIterable<unknown>): Promise<void> {
  try {
    for await (const _ of outputs) { /* each output */ }
  } catch { /* the turn's own failure */ }
}

test('a plan switch OpenCode applied, whose answer the turn\'s abort cut off, is put back at the turn\'s end', { timeout: 30_000 }, async () => {
  const { fetch, state } = holding('plan');
  const harness = await createOpenCodeHarness({ events: turns(2) } as never,
    { options: { fetch, limits: { requestTimeoutMs: 10_000, serverStartTimeoutMs: 10_000 } } });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Work', '1'));
    const aborting = new AbortController();
    const planning = drained(session.startTurn({ ...openCodeTurn('Plan it', '2', 'plan'), signal: aborting.signal }).outputs);
    await until(() => state.answered, 'OpenCode answering the switch');
    aborting.abort();
    await planning;
    // The aborted turn's stream ends at once; the provider puts the agent back as the turn's own cleanup ends.
    await until(() => writes(harness).length > 2, 'the agent put back', 400).catch(() => undefined);
    assert.deepEqual(writes(harness), [['prompt', null], ['agent', 'plan'], ['agent', 'build']]);
  } finally {
    await harness.dispose();
  }
});

test('a session following OpenCode\'s default whose catch-up write OpenCode applied, its answer arriving after the request timeout, '
  + 'still follows it: the plan turn runs, and its end puts back OpenCode\'s default as it is then', { timeout: 30_000 }, async () => {
  const { fetch } = holding('review');
  const harness = await createOpenCodeHarness({ events: turns(3),
    extraAgents: [{ id: 'review', name: 'Review', mode: 'primary' }, { id: 'custom', name: 'Custom', mode: 'primary' }],
    configChanges: [{ fromRead: 3, documents: [{ type: 'document', info: { default_agent: 'review' } }] },
      { fromRead: 4, documents: [{ type: 'document', info: { default_agent: 'custom' } }] }],
  } as never, { options: { fetch, limits: { requestTimeoutMs: 1_000, serverStartTimeoutMs: 10_000 } } });
  try {
    const session = await harness.createSession();
    // The first plan turn puts back OpenCode's default, `build`, which the session then follows.
    await runOpenCodeTurn(session, openCodeTurn('Plan it', '1', 'plan'));
    // The second takes OpenCode's default, now `review`, first. Its answer comes too late, and OpenCode's report right after
    // it shows it held, so the turn runs in plan mode and its end puts back OpenCode's default as it is then, `custom`.
    await drained(session.startTurn(openCodeTurn('Plan again', '2', 'plan')).outputs);
    await runOpenCodeTurn(session, openCodeTurn('Do it', '3'));
    assert.deepEqual(writes(harness), [['agent', 'plan'], ['prompt', null], ['agent', 'build'], ['agent', 'review'], ['agent', 'plan'], ['prompt', null],
      ['agent', 'custom'], ['prompt', null]]);
  } finally {
    await harness.dispose();
  }
});

test('a plan switch whose answer arrives after the request timeout is settled by OpenCode\'s report: the turn runs in plan mode, which '
  + 'goes back at its end, and the next turn prompts OpenCode back on its agent', { timeout: 30_000 }, async () => {
  const { fetch } = holding('plan');
  const harness = await createOpenCodeHarness({ events: turns(3) } as never,
    { options: { fetch, limits: { requestTimeoutMs: 1_000, serverStartTimeoutMs: 10_000 } } });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Work', '1'));
    await drained(session.startTurn(openCodeTurn('Plan it', '2', 'plan')).outputs);
    await runOpenCodeTurn(session, openCodeTurn('Work again', '3'));
    assert.deepEqual(writes(harness), [['prompt', null], ['agent', 'plan'], ['prompt', null], ['agent', 'build'], ['prompt', null]]);
  } finally {
    await harness.dispose();
  }
});
