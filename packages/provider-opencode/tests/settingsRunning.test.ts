// ------------------------------------------------------------------------------------------------
//                settingsRunning.test.ts - A plan turn OpenCode is running, canceled or asked for a selection: nothing goes back while it runs (item 7, review 22)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, until } from './support/harness.js';

const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: 'build', model: { providerID: 'openai', id: 'gpt-6.1-sol', variant: 'default' } } };
const limits = { requestTimeoutMs: 10_000, serverStartTimeoutMs: 10_000 };
/** A plan turn OpenCode runs until it is interrupted: its prompt delivered, its execution started and never ended on its own. */
const running = [[...openCodeSyntheticTurn([], 'msg_running_plan').slice(0, -1),
  { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: OPENCODE_TEST_SESSION } } }]] as const;
/** The agent writes and interrupts OpenCode received, in order. */
const order = (requests: readonly Readonly<Record<string, any>>[]) => requests
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && /\/(agent|interrupt)$/u.test(String(entry.path)))
  .map((entry) => (String(entry.path).endsWith('/interrupt') ? 'interrupt' : entry.body?.agent));

for (const [kind, create] of [
  ['spawned', (failures = {}) => createOpenCodeHarness({ sessions, events: running as never, persistReplay: true, ...failures }, { options: { limits } })],
  ['attached', (failures = {}) => createOpenCodeAttachHarness({ sessions, events: running as never, ...failures }, { options: { limits } })],
] as const) {
  /** Starts a plan turn and returns once OpenCode accepted its prompt, with the rest of its outputs drained in the background. */
  async function runningPlan(harness: Awaited<ReturnType<typeof create>>, signal?: AbortSignal) {
    const session = await harness.resumeSession();
    const outputs = session.startTurn({ ...openCodeTurn('Plan it', '1', 'plan'), ...(signal ? { signal } : {}) }).outputs[Symbol.asyncIterator]();
    for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
      if (next.value.kind === 'event' && next.value.event.type === 'turn.started') break;
    }
    const drained = (async () => { for (let next = await outputs.next(); !next.done; next = await outputs.next()) { /* each output */ } })().catch(() => undefined);
    return { session, drained };
  }

  test(`a plan turn OpenCode is running, canceled on a ${kind} server, keeps plan mode until OpenCode ended it: close puts it back after `
    + 'the interrupt', { timeout: 30_000 }, async () => {
    const harness = await create();
    try {
      const cancel = new AbortController();
      const { session, drained } = await runningPlan(harness, cancel.signal);
      cancel.abort();
      // The canceled turn's outputs end at a yield, so its own cleanup puts nothing back; close does, once OpenCode ended the turn.
      await drained;
      await session.close({ reason: 'idle' });
      assert.deepEqual(order(harness.requests()), ['plan', 'interrupt', 'build']);
    } finally {
      await harness.dispose();
    }
  });

  test(`a canceled plan turn whose interrupt OpenCode does not confirm, on a ${kind} server, keeps plan mode; close puts it back once the `
    + 'turn\'s connection is torn down, a spawned OpenCode started again', { timeout: 30_000 }, async () => {
    const harness = await create({ interruptFailures: 1 });
    try {
      const cancel = new AbortController();
      const { session, drained } = await runningPlan(harness, cancel.signal);
      cancel.abort();
      await drained;
      // The turn's cleanup ends with its teardown: an attached server's settled by a second interrupt; a spawned one stopped.
      await until(() => order(harness.requests()).filter((call) => call === 'interrupt').length > 1, 'the teardown', 1_500).catch(() => undefined);
      await session.close({ reason: 'idle' });
      const seen = harness.requests().filter((entry) => entry.kind === 'launch' || (entry.kind === 'request' && entry.method === 'POST'
        && /\/(agent|interrupt)$/u.test(String(entry.path)))).map((entry) => (entry.kind === 'launch' ? 'launch' : order([entry])[0]));
      const build = seen.indexOf('build');
      assert.ok(build > seen.lastIndexOf('interrupt') && seen.lastIndexOf('build') === build, JSON.stringify(seen));
      if (kind === 'spawned') assert.ok(seen.slice(seen.indexOf('interrupt'), build).includes('launch'), JSON.stringify(seen));
    } finally {
      await harness.dispose();
    }
  });

  test(`a selection asked while OpenCode runs a plan turn, on a ${kind} server, is refused and writes nothing; close then puts plan mode `
    + 'back once the turn ended', { timeout: 30_000 }, async () => {
    const harness = await create();
    try {
      const { session, drained } = await runningPlan(harness);
      const configuration = (session as unknown as { configuration: { applyConfigurationSelection(input: unknown): Promise<unknown> } }).configuration;
      await assert.rejects(configuration.applyConfigurationSelection({ selection: { key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1,
        value: { fieldKind: 'single_select', optionId: 'build' } } }), { reasonCode: 'opencode_session_busy' });
      await session.close({ reason: 'idle' });
      await drained;
      assert.deepEqual(order(harness.requests()), ['plan', 'interrupt', 'build']);
    } finally {
      await harness.dispose();
    }
  });
}
