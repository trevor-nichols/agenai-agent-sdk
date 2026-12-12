// ------------------------------------------------------------------------------------------------
//                settingWritersAtClose.test.ts - Close puts the settings back last, after a starting turn's own writes (item 7, MS012 deferral)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, until } from './support/harness.js';

const found = { agent: 'build', model: { providerID: 'openai', id: 'gpt-6.1-sol', variant: 'default' } };
const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, ...found } };
const limits = { requestTimeoutMs: 10_000, serverStartTimeoutMs: 10_000 };

/** Every write to the session's agent or model, in order. */
const writes = (requests: readonly Readonly<Record<string, any>>[]) => requests
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && /\/(agent|model)$/u.test(String(entry.path)))
  .map((entry) => [String(entry.path).replace(`/api/session/${OPENCODE_TEST_SESSION}/`, ''), entry.body?.agent ?? entry.body?.model ?? null]);

/**
 * A `fetch` that never sends the turn's prompt: its connection stalls and then fails, as a stalled connection does, no
 * request timeout ending a write (item 7, review 31 A). Close's put-back of the found model is read back 500 ms late,
 * while the turn that close aborted puts plan mode back.
 */
function stalledPrompt() {
  const state = { stalled: false, putBack: false, readBack: false };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const { pathname } = new URL(String(url));
    if (state.putBack && (init?.method ?? 'GET') === 'GET' && pathname === `/api/session/${OPENCODE_TEST_SESSION}`) {
      state.putBack = false;
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        return await globalThis.fetch(url, init);
      } finally {
        state.readBack = true;
      }
    }
    if (init?.method === 'POST' && pathname.endsWith('/model') && String(init.body).includes(found.model.id)) state.putBack = true;
    if (init?.method !== 'POST' || !pathname.endsWith('/prompt')) return globalThis.fetch(url, init);
    state.stalled = true;
    return new Promise((_, reject) => setTimeout(() => reject(new TypeError('fetch failed')), 1_500));
  };
  return { fetch, state };
}

for (const [kind, create] of [
  // A spawned OpenCode keeps its sessions across a restart, so close may put values back through one started again.
  ['spawned', (fetch: typeof globalThis.fetch) => createOpenCodeHarness({ sessions, events: [[]], persistReplay: true }, { options: { fetch, limits } })],
  // An attached OpenCode's close and disposal end at their own deadlines here: the prompt they owe settles only by its answer.
  ['attached', (fetch: typeof globalThis.fetch) => createOpenCodeAttachHarness({ sessions, events: [[]] },
    { options: { fetch, limits: { ...limits, closeTimeoutMs: 4_000, disposeTimeoutMs: 4_000 } } })],
] as const) {
  test(`close puts back every setting the provider changed last, on a ${kind} server: a turn still starting puts back plan mode `
    + 'before it or not at all, so a member\'s choice that turn writes never lands after close\'s put-back; close resolves once OpenCode '
    + 'has answered its put-back', { timeout: 30_000 }, async () => {
    const { fetch, state } = stalledPrompt();
    const harness = await create(fetch);
    try {
      const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'model', optionId: 'openai/gpt-6.1-terra' }]));
      const drained = (async () => {
        try {
          for await (const _ of session.startTurn(openCodeTurn('Plan it', '1', 'plan')).outputs) { /* each output */ }
        } catch { /* the turn's own end, as close aborts it */ }
      })();
      await until(() => state.stalled, 'the turn\'s prompt sent');
      const closed = await Promise.resolve(session.close({ reason: 'idle' })).then(() => 'closed',
        (error: { reasonCode?: string; owed?: readonly string[] }) => `${error.reasonCode} owing ${String(error.owed)}`);
      // The prompt, handed to the transport and its send refused, is no proof OpenCode never received it: on an attached
      // server, whose exit is never observed, it stays owed, so close returns at its deadline with it owed (item 7).
      assert.equal(closed, kind === 'spawned' ? 'closed' : 'opencode_close_deadline_exceeded owing session.prompt');
      assert.equal(state.readBack, kind === 'spawned', 'a restore waits for attributable quiescence');
      await drained;
      assert.deepEqual(writes(harness.requests()), [
        ['agent', 'plan'], ['model', { providerID: 'openai', id: 'gpt-6.1-terra', variant: 'default' }],
        ...(kind === 'spawned' ? [['agent', 'build'], ['model', found.model]] : []),
      ]);
    } finally {
      await harness.dispose();
    }
  });
}

/** A plan turn OpenCode runs until it is interrupted: its prompt delivered, its execution started and never ended on its own. */
const running = [[...openCodeSyntheticTurn([], 'msg_running_plan').slice(0, -1),
  { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: OPENCODE_TEST_SESSION } } }]] as const;

for (const [kind, create] of [
  ['spawned', () => createOpenCodeHarness({ sessions, events: running as never, persistReplay: true }, { options: { limits } })],
  ['attached', () => createOpenCodeAttachHarness({ sessions, events: running as never }, { options: { limits } })],
] as const) {
  test(`close of a session whose plan turn OpenCode is running, on a ${kind} server, interrupts the turn and puts plan mode back only `
    + 'once OpenCode ended it, since OpenCode loads the session\'s agent at each step', { timeout: 30_000 }, async () => {
    const harness = await create();
    try {
      const session = await harness.resumeSession();
      const outputs = session.startTurn(openCodeTurn('Plan it', '1', 'plan')).outputs[Symbol.asyncIterator]();
      for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
        if (next.value.kind === 'event' && next.value.event.type === 'turn.started') break;
      }
      const drained = (async () => { for (let next = await outputs.next(); !next.done; next = await outputs.next()) { /* each output */ } })().catch(() => undefined);
      await session.close({ reason: 'idle' });
      await drained;
      const order = harness.requests().filter((entry) => entry.kind === 'request' && entry.method === 'POST' && /\/(agent|interrupt)$/u.test(String(entry.path)))
        .map((entry) => (String(entry.path).endsWith('/interrupt') ? 'interrupt' : entry.body?.agent));
      assert.deepEqual(order, ['plan', 'interrupt', 'build']);
    } finally {
      await harness.dispose();
    }
  });
}
