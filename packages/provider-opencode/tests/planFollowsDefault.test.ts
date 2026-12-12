// ------------------------------------------------------------------------------------------------
//                planFollowsDefault.test.ts - A restored agent leaves the session following OpenCode's default (round 19 item 5)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { OPENCODE_DEFAULT_OPTION_ID } from '../src/node/configurationCatalog.js';
import { openCodeBackgroundWrites } from '../src/node/joinedCalls.js';
import { createOpenCodeSessionSettings } from '../src/node/sessionSettings.js';
import { createOpenCodeHarness, type OpenCodeHarness, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION,
  runOpenCodeTurn } from './support/harness.js';

const writes = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && /\/(agent|prompt)$/u.test(String(entry.path)))
  .map((entry) => [String(entry.path).replace(`/api/session/${OPENCODE_TEST_SESSION}/`, ''), entry.body?.agent ?? null]);

/**
 * Recorded turns; OpenCode's default changes to `review` from the scripted `/api/config` read on. The opening reads twice,
 * and each plan turn reads once for its restore and once after it ends.
 */
async function scene(turns: number, fromRead: number) {
  return createOpenCodeHarness({
    events: [Array.from({ length: turns }, (_, index) => openCodeSyntheticTurn([], `msg_follow_${index}`)).flat()],
    extraAgents: [{ id: 'review', name: 'Review', mode: 'primary' }, { id: 'triage', name: 'Triage', mode: 'primary' }],
    configChange: { fromRead, documents: [{ type: 'document', info: { default_agent: 'review' } }] },
  } as never, { options: { limits: { requestTimeoutMs: 10_000, serverStartTimeoutMs: 10_000 } } });
}

type Session = Awaited<ReturnType<OpenCodeHarness['createSession']>>;

/** The member selects `optionId` for `key` through the session's configuration port, as an application does. */
async function select(session: Session, key: string, optionId: string): Promise<void> {
  const configuration = (session as unknown as { configuration: { applyConfigurationSelection(input: unknown): Promise<{ status: string }> } }).configuration;
  assert.equal((await configuration.applyConfigurationSelection({ selection: {
    key, expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId } } })).status, 'completed');
}

/** The catalog shows what the session last read from OpenCode, without reading. */
async function untilDefault(session: Session, name: string): Promise<void> {
  const listed = async () => JSON.stringify(await (session as unknown as { configuration: { listConfiguration(): unknown } })
    .configuration.listConfiguration());
  while (!(await listed()).includes(`OpenCode default (${name})`)) await new Promise((resolve) => setTimeout(resolve, 10));
}

test('a second plan turn puts back OpenCode\'s default as it is then, `review`, not the `build` the first restore wrote', { timeout: 30_000 }, async () => {
  const harness = await scene(2, 4);
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Plan it', '1', 'plan'));
    await runOpenCodeTurn(session, openCodeTurn('Plan again', '2', 'plan'));
    assert.deepEqual(writes(harness), [['agent', 'plan'], ['prompt', null], ['agent', 'build'], ['agent', 'plan'], ['prompt', null], ['agent', 'review']]);
  } finally {
    await harness.dispose();
  }
});

test('a plan turn on a session following OpenCode\'s default first takes the default read after the turn before', { timeout: 30_000 }, async () => {
  const harness = await scene(2, 3);
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Plan it', '1', 'plan'));
    await untilDefault(session, 'Review');
    await runOpenCodeTurn(session, openCodeTurn('Plan again', '2', 'plan'));
    assert.deepEqual(writes(harness), [['agent', 'plan'], ['prompt', null], ['agent', 'build'], ['agent', 'review'], ['agent', 'plan'], ['prompt', null],
      ['agent', 'review']]);
  } finally {
    await harness.dispose();
  }
});

test('with the configuration\'s agent pending, plan turns write what they write with none, the default caught up included, and the '
  + 'next default turn carries it (review 24 A: a pending choice is no plan turn\'s)', { timeout: 30_000 }, async () => {
  const harness = await scene(3, 3);
  try {
    const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'agent', optionId: 'triage' }]));
    await runOpenCodeTurn(session, openCodeTurn('Plan it', '1', 'plan'));
    await untilDefault(session, 'Review');
    await runOpenCodeTurn(session, openCodeTurn('Plan again', '2', 'plan'));
    await runOpenCodeTurn(session, openCodeTurn('Do it', '3'));
    assert.deepEqual(writes(harness), [['agent', 'plan'], ['prompt', null], ['agent', 'build'], ['agent', 'review'], ['agent', 'plan'], ['prompt', null],
      ['agent', 'review'], ['agent', 'triage'], ['prompt', null]]);
  } finally {
    await harness.dispose();
  }
});

test('a default turn after a plan turn runs on OpenCode\'s default as it is then', { timeout: 30_000 }, async () => {
  const harness = await scene(2, 3);
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Plan it', '1', 'plan'));
    await untilDefault(session, 'Review');
    await runOpenCodeTurn(session, openCodeTurn('Do it', '2'));
    assert.deepEqual(writes(harness), [['agent', 'plan'], ['prompt', null], ['agent', 'build'], ['agent', 'review'], ['prompt', null]]);
  } finally {
    await harness.dispose();
  }
});

test('an explicit selection of `build` while OpenCode\'s default is `build` is the member\'s choice: OpenCode\'s default changing to '
  + '`review` leaves the next turn on `build`', { timeout: 30_000 }, async () => {
  const harness = await scene(2, 2);
  try {
    const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'agent', optionId: 'build' }]));
    await runOpenCodeTurn(session, openCodeTurn('Look around', '1'));
    await untilDefault(session, 'Review');
    await runOpenCodeTurn(session, openCodeTurn('Do it', '2'));
    assert.deepEqual(writes(harness), [['agent', 'build'], ['prompt', null], ['prompt', null]]);
  } finally {
    await harness.dispose();
  }
});

test('selecting `build` while the session follows OpenCode\'s default `build` makes it the member\'s choice: after the default '
  + 'changes to `review`, a plan turn goes back to `build` and the next turn stays on it, nothing written for `review`', { timeout: 30_000 }, async () => {
  const harness = await scene(3, 3);
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Plan it', '1', 'plan'));
    await select(session, 'agent', 'build');
    await untilDefault(session, 'Review');
    await runOpenCodeTurn(session, openCodeTurn('Plan again', '2', 'plan'));
    await runOpenCodeTurn(session, openCodeTurn('Do it', '3'));
    assert.deepEqual(writes(harness), [['agent', 'plan'], ['prompt', null], ['agent', 'build'], ['agent', 'plan'], ['prompt', null],
      ['agent', 'build'], ['prompt', null]]);
  } finally {
    await harness.dispose();
  }
});

test('a plan switch OpenCode refuses keeps the session following its default: after `review` was taken and `plan` refused, '
  + 'OpenCode\'s default changing to `custom` is taken before the next turn, never `review` left pinned', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({
    events: [[...openCodeSyntheticTurn([], 'msg_refused_0'), ...openCodeSyntheticTurn([], 'msg_refused_1')]],
    extraAgents: [{ id: 'review', name: 'Review', mode: 'primary' }, { id: 'custom', name: 'Custom', mode: 'primary' }],
    configChanges: [{ fromRead: 3, documents: [{ type: 'document', info: { default_agent: 'review' } }] },
      // Read by the refused turn as it puts its agent back.
      { fromRead: 4, documents: [{ type: 'document', info: { default_agent: 'custom' } }] }],
    // The agent switches: `plan`, `build` put back, `review` taken, then the second plan turn's `plan`, refused.
    rejectedAgentWrites: [3],
  } as never, { options: { limits: { requestTimeoutMs: 10_000, serverStartTimeoutMs: 10_000 } } });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Plan it', '1', 'plan'));
    await untilDefault(session, 'Review');
    const refused = await runOpenCodeTurn(session, openCodeTurn('Plan again', '2', 'plan'));
    await untilDefault(session, 'Custom');
    await runOpenCodeTurn(session, openCodeTurn('Do it', '3'));
    assert.equal((refused.at(-1) as { payload?: { outcome?: string } }).payload?.outcome, 'failed');
    assert.deepEqual(writes(harness), [['agent', 'plan'], ['prompt', null], ['agent', 'build'], ['agent', 'review'], ['agent', 'plan'],
      ['agent', 'custom'], ['prompt', null]]);
  } finally {
    await harness.dispose();
  }
});

/**
 * OpenCode's session as the controller sees it: every write lands and each read reports it. A plan turn and its
 * restore on OpenCode's default `build` leave the session following that default; `written` holds what follows.
 */
async function following() {
  const state: { agent?: string } = {};
  const written: string[] = [];
  const client = { request: async (request: { method: string; body?: unknown }) => {
    if (request.method !== 'POST') return { data: { id: 'ses_follow', ...state } } as never;
    state.agent = (request.body as { agent: string }).agent;
    written.push(state.agent);
    return undefined as never;
  } };
  const settings = createOpenCodeSessionSettings({ nativeSessionId: 'ses_follow', selections: new Map() });
  const effective = (defaultAgent: string) => ({ agents: [{ id: 'plan', label: 'Plan' }], models: [], defaultAgent }) as never;
  await settings.beginTurn({ client, owner: openCodeBackgroundWrites, effective: effective('build'), interactionMode: 'plan' });
  assert.deepEqual((await settings.endPlanTurn({ client, owner: openCodeBackgroundWrites, effective: effective('build') })).restored, true);
  written.splice(0);
  const select = (agent: string, defaultAgent: string) => settings.select({ client, owner: openCodeBackgroundWrites, effective: effective(defaultAgent), selections: new Map([['agent', agent]]) });
  const turn = (defaultAgent: string) => settings.beginTurn({ client, owner: openCodeBackgroundWrites, effective: effective(defaultAgent), interactionMode: 'default' });
  return { state, written, select, turn };
}

test('a session whose agent another client changed no longer follows OpenCode\'s default through the provider', async () => {
  const session = await following();
  session.state.agent = 'custom';
  await session.turn('review');
  await session.turn('other');
  assert.deepEqual(session.written, []);
});

test('a choice matching the followed default is the member\'s, held as if written: it stays while chosen, and withdrawn, the session '
  + 'takes OpenCode\'s default as it is then', async () => {
  const session = await following();
  await session.select('build', 'review');
  await session.select('build', 'review');
  await session.turn('review');
  assert.deepEqual(session.written, []);
  await session.select(OPENCODE_DEFAULT_OPTION_ID, 'review');
  assert.deepEqual(session.written, ['review']);
  // Following the default again: the next default is taken before the next turn.
  await session.turn('custom');
  assert.deepEqual(session.written, ['review', 'custom']);
});

test('a choice written over a followed default goes back to OpenCode\'s default as it is then, never the value it replaced', async () => {
  const session = await following();
  await session.select('custom', 'build');
  await session.select(OPENCODE_DEFAULT_OPTION_ID, 'review');
  await session.turn('review');
  assert.deepEqual(session.written, ['custom', 'review']);
});
