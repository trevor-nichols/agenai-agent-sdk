// ------------------------------------------------------------------------------------------------
//                credentialLateShort.test.ts - A credential shorter than the placeholder, learned mid-turn, never fails a turn (D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH, AGENT_COLLABORATION_TITLE_MAX_LENGTH, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const CHILD = 'ses_late_short_child';
const LATE = { id: 'latecomer', name: 'Latecomer', methods: [{ type: 'env', names: ['LATECOMER_API_KEY'] }], connections: [] };
const child = (type: string, data: Readonly<Record<string, unknown>> = {}, gate?: string): OpenCodeRecordedEvent =>
  ({ ...(gate ? { gate } : {}), event: { type, data: { sessionID: CHILD, ...data } } });
/** OpenCode names the sign-in variable only now, so its value becomes a credential in the middle of the turn. */
const learned: readonly OpenCodeRecordedEvent[] = [{ pauseMs: 300 } as never, { event: { type: 'integration.updated', data: { integrationID: 'latecomer' } } }];

/** One turn whose `LATECOMER_API_KEY` holds `secret`, which OpenCode's catalog names after `body` began. */
async function lateTurn(secret: string, body: readonly OpenCodeRecordedEvent[], inspect?: (session: AgentProviderSession, events: readonly AgentEvent[]) => Promise<void>) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-late-short-')));
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(body)], lateIntegrations: [LATE], lateIntegrationsDelayMs: 400 } as never, {
    driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), LATECOMER_API_KEY: secret } },
  });
  try {
    const session = await harness.createSession();
    // A turn that throws is a failed expectation of its own: the turn must never fail because a credential arrived late.
    const turn = await collectOpenCodeTurn(session, openCodeTurn('Delegate')).then(({ events }) => ({ events, failure: undefined }),
      (error: unknown) => ({ events: [] as AgentEvent[], failure: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }));
    assert.equal(turn.failure, undefined);
    await inspect?.(session, turn.events);
    return turn.events;
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
}

const outcome = (events: readonly AgentEvent[]) => {
  const last = events.at(-1);
  return last?.type === 'turn.completed' ? last.payload.outcome : undefined;
};
const warnings = (events: readonly AgentEvent[]) => events.flatMap((event) => event.type === 'runtime.warning'
  && event.payload.code === 'opencode_credential_learned_after_identity' ? [event.payload.message] : []);

/** A subagent titled `title`, then OpenCode's catalog names the credential, then more of its updates. */
const titled = (title: string): OpenCodeRecordedEvent[] => [
  child('session.created', { parentID: OPENCODE_TEST_SESSION, title }), child('session.execution.started'), ...learned,
  child('session.text.started', { assistantMessageID: 'msg_late_short', ordinal: 0 }),
  child('session.text.delta', { assistantMessageID: 'msg_late_short', ordinal: 0, delta: 'Done.' }),
  child('session.execution.succeeded'),
];

const CASES = [
  // The reviewer's case, at the 8 characters a value only its name protects needs: replacing it would grow the title past 200.
  { name: 'a 9-character credential at the end of a 200-character title', secret: 'L7tv0xQ9z', title: `${'o'.repeat(191)}L7tv0xQ9z`, late: true },
  { name: 'an 8-character credential at the end of a 199-character title', secret: 'Q2wz8mKp', title: `${'o'.repeat(191)}Q2wz8mKp`, late: true },
  { name: 'an 8-character credential at the end of a 198-character title', secret: 'L7tv0xQ9', title: `${'o'.repeat(190)}L7tv0xQ9`, late: true },
  { name: 'half of an 8-character credential at the end of a title', secret: 'Q2wz8mKp', title: `${'o'.repeat(150)}Q2wz`, late: true },
  { name: 'an ordinary value of the same length', secret: 'L7tv0xQ9', title: `${'o'.repeat(191)}YYYYYYYY`, late: false },
] as const;

for (const { name, secret, title, late } of CASES) {
  test(`${name}: the turn completes, the subagent keeps its first-published identity${late ? ', and the application is told' : ''}`, { timeout: 60_000 }, async () => {
    await lateTurn(secret, titled(title), async (session, events) => {
      assert.equal(outcome(events), 'completed');
      const nodes = events.flatMap((event) => (event.type === 'collaboration.updated' ? [event.payload.node] : []));
      assert.ok(nodes.length >= 2);
      assert.deepEqual([...new Set(nodes.map((node) => node.title))], [title]);
      assert.ok(nodes.every((node) => node.title.length <= AGENT_COLLABORATION_TITLE_MAX_LENGTH));
      const told = warnings(events);
      assert.equal(told.length, late ? 2 : 0, 'one warning per identity field that holds the credential');
      assert.ok(told.every((message) => !message.includes(secret)));
      if (late) {
        // Told when OpenCode named the credential, before the subagent's next update.
        const first = events.findIndex((event) => event.type === 'runtime.warning' && event.payload.code === 'opencode_credential_learned_after_identity');
        const update = events.findIndex((event, index) => index > 0 && event.type === 'collaboration.updated' && event.payload.node.status !== nodes[0]!.status);
        assert.ok(first >= 0 && first < update, 'the warning precedes the next update');
      }
      if (session.collaboration.kind !== 'supported') throw new Error('unreachable');
      const inspected = await Promise.resolve(session.collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: nodes[0]!.collaborationId } }))
        .then((node) => node.title, (error: unknown) => (error instanceof Error ? error.name : String(error)));
      assert.equal(inspected, title);
    });
  });
}

test('a subagent call carried into the next turn ends this turn\'s segment within its bounds when a short credential was learned after its summary', { timeout: 60_000 }, async () => {
  const secret = 'L7tv0xQ9';
  const command = `${'c'.repeat(AGENT_PROTOCOL_SUMMARY_MAX_LENGTH - secret.length)}${secret}`;
  const call = { id: 'call_late_short', assistantMessageID: 'msg_late_short_call' };
  const events = await lateTurn(secret, [
    child('session.created', { parentID: OPENCODE_TEST_SESSION, title: 'Background build' }), child('session.execution.started'),
    child('session.tool.input.started', { ...call, name: 'bash' }), child('session.tool.called', { ...call, input: { command }, executed: true }),
    ...learned,
  ]);
  assert.equal(outcome(events), 'completed');
  const ends = events.flatMap((event) => (event.type === 'item.completed' && event.payload.itemKind === 'command_execution' ? [event.payload] : []));
  assert.equal(ends.length, 1, 'the carried call\'s segment ends exactly once');
  const summary = ends[0]?.details?.commandSummary ?? '';
  assert.ok(summary.length <= AGENT_PROTOCOL_SUMMARY_MAX_LENGTH && !summary.includes(secret), `${summary.length} characters`);
  assert.ok(summary.startsWith('c'.repeat(1_000)), 'the summary is OpenCode\'s command, cut at its raw boundary');
});

/** Each node's titles as published, by node in order, and what inspecting each returns. */
async function identities(session: AgentProviderSession, events: readonly AgentEvent[]) {
  const nodes = new Map<string, Set<string>>();
  for (const event of events) if (event.type === 'collaboration.updated') {
    const { collaborationId, title, objective } = event.payload.node;
    (nodes.get(collaborationId) ?? nodes.set(collaborationId, new Set()).get(collaborationId)!).add(JSON.stringify([title, objective]));
  }
  if (session.collaboration.kind !== 'supported') throw new Error('unreachable');
  const { collaboration } = session;
  return Promise.all([...nodes].map(async ([collaborationId, shown]) => ({
    shown: [...shown].map((entry) => JSON.parse(entry) as [string, string]),
    inspected: await Promise.resolve(collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: collaborationId as never } }))
      .then(({ title, objective }) => [title, objective], (error: unknown) => (error instanceof Error ? error.name : String(error))),
  })));
}

const P = '[REDACTED]';
// A field is settled whole, then cut between units: a placeholder that does not fit is left out whole, and a run that
// diverges in OpenCode's text is ordinary where the cut falls too (D56).
/** A subagent titled `title` runs; OpenCode's catalog names the credential during that run; then the subagent runs again. */
const rerun = (title: string): OpenCodeRecordedEvent[] => [
  child('session.created', { parentID: OPENCODE_TEST_SESSION, title }), child('session.execution.started'), ...learned,
  child('session.execution.succeeded'), child('session.execution.started'), child('session.execution.succeeded'),
];

const RERUNS = [
  { name: 'a credential starts a 199-character title and 7 of its 8 characters end it', secret: 'L7tv0xQ9', title: `L7tv0xQ9${'o'.repeat(183)}L7tv0xQZ`,
    next: [`${P}${'o'.repeat(183)}L7tv0xQ`, `${P}${'o'.repeat(183)}L7tv0xQZ`] },
  { name: '6 of an 8-character credential end the title', secret: 'Q2wz8mKp', title: `${'o'.repeat(150)}Q2wz8m`, next: [`${'o'.repeat(150)}${P}`, `${'o'.repeat(150)}${P}`] },
  { name: 'the end of a credential starts the title', secret: 'L7tv0xQ9', title: `tv0xQ9 ${'o'.repeat(150)}`, next: [`${P} ${'o'.repeat(150)}`, `${P} ${'o'.repeat(150)}`] },
] as const;

for (const { name, secret, title, next } of RERUNS) {
  test(`${name}: the subagent's next execution, first published once the credential is known, is settled from OpenCode's title`, { timeout: 60_000 }, async () => {
    await lateTurn(secret, rerun(title), async (session, events) => {
      assert.equal(outcome(events), 'completed');
      assert.deepEqual(await identities(session, events), [
        { shown: [[title, title]], inspected: [title, title] },
        { shown: [next], inspected: next },
      ]);
      assert.equal(warnings(events).length, 2, 'only the first execution\'s node is told of');
    });
  });
}

/** OpenCode's catalog names the credential, then a subagent titled `title` starts and ends. */
const after = (title: string): OpenCodeRecordedEvent[] => [
  ...learned, { pauseMs: 200 } as never, child('session.created', { parentID: OPENCODE_TEST_SESSION, title }), child('session.execution.started'),
  child('session.execution.succeeded'),
];

const AFTER = [
  { name: 'a 9-character credential ends a 200-character title', secret: 'L7tv0xQ9z', title: `${'o'.repeat(191)}L7tv0xQ9z`, shown: ['o'.repeat(191), `${'o'.repeat(191)}${P}`] },
  { name: 'an 8-character credential ends a 200-character title', secret: 'R5mx9TdZ', title: `${'o'.repeat(192)}R5mx9TdZ`, shown: ['o'.repeat(192), `${'o'.repeat(192)}${P}`] },
  { name: 'an 8-character credential ends a 199-character title', secret: 'Q2wz8mKp', title: `${'o'.repeat(191)}Q2wz8mKp`, shown: ['o'.repeat(191), `${'o'.repeat(191)}${P}`] },
  { name: 'an 8-character credential ends a 4,000-character objective', secret: 'L7tv0xQ9', title: `${'o'.repeat(AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH - 8)}L7tv0xQ9`,
    shown: ['o'.repeat(AGENT_COLLABORATION_TITLE_MAX_LENGTH), 'o'.repeat(AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH - 8)] },
] as const;

for (const row of AFTER) {
  test(`${row.name}, first published after the credential is known: settled whole, then cut between units within its bound, with nothing to tell`, { timeout: 60_000 }, async () => {
    await lateTurn(row.secret, after(row.title), async (session, events) => {
      assert.equal(outcome(events), 'completed');
      assert.deepEqual(await identities(session, events), [{ shown: [row.shown], inspected: row.shown }]);
      assert.deepEqual(warnings(events), []);
    });
  });
}

/** After the catalog names the credential, OpenCode sends more, or nothing until the stop: the application is told either way. */
const STOPS = [
  ['OpenCode sends more', [child('session.text.started', { assistantMessageID: 'msg_late_short', ordinal: 0 })]],
  ['OpenCode sends nothing until the stop', []],
] as const;

for (const [then, more] of STOPS) test(`a subagent stopped after the credential in its title is known, and ${then}: the stop and its end both return the title as first published`, { timeout: 60_000 }, async () => {
  const secret = 'L7tv0xQ9';
  const title = `${'o'.repeat(191)}${secret}`;
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-late-short-')));
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    child('session.created', { parentID: OPENCODE_TEST_SESSION, title }), child('session.execution.started'), ...learned, ...more,
    child('session.execution.interrupted', {}, 'interrupt'),
  ])], lateIntegrations: [LATE], lateIntegrationsDelayMs: 400 } as never, {
    driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), LATECOMER_API_KEY: secret } },
  });
  try {
    const session = await harness.createSession();
    if (session.collaboration.kind !== 'supported') throw new Error('unreachable');
    const { collaboration } = session;
    const events: AgentEvent[] = [];
    let stop: Promise<string> | undefined;
    const stopping = () => {
      const node = events.find((event) => event.type === 'collaboration.updated');
      const collaborationId = node?.type === 'collaboration.updated' ? node.payload.node.collaborationId : undefined;
      return Promise.resolve(collaboration.controlCollaboration({ control: { action: 'stop', collaborationId: collaborationId as never, reason: 'user_requested' } }))
        .then((node) => `${node.status}:${node.title}`, (error: unknown) => (error instanceof Error ? error.name : String(error)));
    };
    // The application stops the subagent once it is told; told too late, it stops it anyway and the test fails.
    let untold = false;
    const deadline = setTimeout(() => {
      if (stop) return;
      untold = true;
      stop = stopping();
    }, 10_000);
    for await (const output of session.startTurn(openCodeTurn('Delegate')).outputs) {
      if (output.kind !== 'event') continue;
      events.push(output.event);
      if (stop || warnings([output.event]).length === 0) continue;
      stop = stopping();
    }
    clearTimeout(deadline);
    assert.equal(untold, false, 'the application was told the credential became known');
    const unanswered = new Promise<string>((resolve) => { setTimeout(resolve, 10_000, 'the stop was not answered').unref(); });
    assert.equal(await Promise.race([stop, unanswered]), `canceled:${title}`);
    const ends = events.flatMap((event) => (event.type === 'collaboration.updated' && event.payload.node.status === 'canceled' ? [event.payload.node.title] : []));
    assert.deepEqual(ends, [title]);
    assert.equal(outcome(events), 'completed');
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});
