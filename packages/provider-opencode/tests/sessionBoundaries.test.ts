// ------------------------------------------------------------------------------------------------
//                sessionBoundaries.test.ts - A stop or close never sends a selection no request carried, and settles one on the wire (item 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { collectOpenCodeTurn, createOpenCodeHarness, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn,
  OPENCODE_TEST_SESSION } from './support/harness.js';

const path = `/api/session/${OPENCODE_TEST_SESSION}`;
const scenario = {
  sessions: { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: 'build' } },
  events: [openCodeSyntheticTurn([], 'msg_review24_next')],
  extraAgents: [{ id: 'triage', name: 'Triage', mode: 'primary' }],
  persistReplay: true,
};
const pending = openCodeSelectedConfiguration([{ key: 'agent', optionId: 'triage' }]);
type Requests = readonly Readonly<Record<string, any>>[];
/** Each agent switch and prompt, in order. */
const order = (requests: Requests) => requests.filter((entry) => entry.kind === 'request' && entry.method === 'POST'
  && [`${path}/agent`, `${path}/prompt`].includes(entry.path))
  .map((entry) => (String(entry.path).endsWith('/prompt') ? 'prompt' : entry.body.agent));
const modelWrites = (requests: Requests) => requests.filter((entry) => entry.kind === 'request' && entry.method === 'POST'
  && entry.path === `${path}/model`).map((entry) => entry.body.model.id);
type Turn = Awaited<ReturnType<typeof collectOpenCodeTurn>>;
const outcome = (turn: Turn) => (turn.events.findLast((event) => event.type === 'turn.completed')?.payload as { outcome?: string } | undefined)?.outcome;

/** The member selects the `triage` agent through the session's configuration port, as an application does. */
const selectAgent = (session: AgentProviderSession) => (session as unknown as {
  configuration: { applyConfigurationSelection(input: unknown): Promise<{ status: string }> } }).configuration.applyConfigurationSelection({
  selection: { key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'triage' } } });
const interrupt = (session: AgentProviderSession, turnId: string) => {
  assert.ok(session.interruption.kind === 'supported');
  return session.interruption.interruptTurn({ turnId: parseAgentTurnId(turnId), reason: 'user_requested' });
};

/**
 * A `fetch` that holds the next matching request once armed, after the `skip` matching ones before it, before sending it or
 * (`replyFirst`) after OpenCode answered it.
 */
function fetchGate(matches: (pathname: string, method: string) => boolean, { replyFirst = false } = {}) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let [armed, skipping] = [false, 0];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (!armed || !matches(new URL(String(url)).pathname, init?.method ?? 'GET')) return globalThis.fetch(url, init);
    if (skipping > 0) {
      skipping -= 1;
      return globalThis.fetch(url, init);
    }
    armed = false;
    const response = replyFirst ? await globalThis.fetch(url, init) : undefined;
    entered.resolve();
    await release.promise;
    return response ?? globalThis.fetch(url, init);
  };
  return { entered: entered.promise, arm: (skip = 0) => { [armed, skipping] = [true, skip]; }, release: () => release.resolve(), fetch };
}

for (const [kind, create] of [
  ['attached', (fetch: typeof globalThis.fetch) => createOpenCodeAttachHarness(scenario as never, { options: { fetch } })],
  ['spawned', (fetch: typeof globalThis.fetch) => createOpenCodeHarness(scenario as never, { options: { fetch } })],
] as const) {
  for (const mode of ['default', 'plan'] as const) {
    for (const boundary of ['read', 'switch'] as const) {
      const match = boundary === 'read' ? (url: string, method: string) => url === path && method === 'GET'
        : (url: string, method: string) => url === `${path}/agent` && method === 'POST';

      // A switch handed to the transport before the stop is on the wire: OpenCode's answer settles it (review 26 A).
      const landed = boundary === 'switch';
      test(landed ? `a ${mode} turn stopped while its first switch is with the transport, on a ${kind} server, has that switch settled by `
        + 'OpenCode\'s answer, and the next turn carries only what is left' : `a ${mode} turn stopped before its first read, on a ${kind} server, `
        + 'writes nothing and leaves the configuration\'s agent for the next turn, whose own requests carry it', { timeout: 15_000 }, async () => {
        const gate = fetchGate(match);
        const harness = await create(gate.fetch);
        try {
          const session = await harness.resumeSession(pending);
          gate.arm();
          const started = collectOpenCodeTurn(session, openCodeTurn('Will stop', '1', mode)).catch((error: Error) => ({ error }));
          await gate.entered;
          const stopped = await interrupt(session, '1');
          gate.release();
          const canceled = await started;
          const beforeNextTurn = order(harness.requests());
          const next = await collectOpenCodeTurn(session, openCodeTurn('Next turn', '2'));
          // OpenCode's report after the landed switch settled it, though the turn stopped: neither turn is told it is unconfirmed.
          const unconfirmed = [...'events' in canceled ? canceled.events : [], ...next.events].filter((event) => event.type === 'runtime.warning'
            && (event.payload as { code?: string }).code === 'opencode_setting_unconfirmed').length;
          assert.deepEqual({ stopped: stopped.status, canceled: 'error' in canceled ? canceled.error.name : outcome(canceled), beforeNextTurn,
            next: outcome(next), throughNextTurn: order(harness.requests()), unconfirmed },
          { stopped: 'completed', canceled: 'canceled', next: 'completed', unconfirmed: 0,
            ...!landed ? { beforeNextTurn: [], throughNextTurn: ['triage', 'prompt'] }
            : mode === 'default' ? { beforeNextTurn: ['triage'], throughNextTurn: ['triage', 'prompt'] }
            : { beforeNextTurn: ['plan', 'build'], throughNextTurn: ['plan', 'build', 'triage', 'prompt'] } });
        } finally {
          gate.release();
          await harness.dispose();
        }
      });

      test(landed ? `close while a ${mode} turn's first switch is with the transport, on a ${kind} server, has that switch settled and puts it back`
        : `close before a ${mode} turn's first read, on a ${kind} server, writes nothing`, { timeout: 15_000 }, async () => {
        const gate = fetchGate(match);
        const harness = await create(gate.fetch);
        try {
          const session = await harness.resumeSession(pending);
          gate.arm();
          const started = collectOpenCodeTurn(session, openCodeTurn('Will close', '1', mode)).catch(() => undefined);
          await gate.entered;
          const closing = session.close({ reason: 'idle' });
          gate.release();
          await Promise.all([closing, started]);
          const beforeResume = order(harness.requests());
          const next = await collectOpenCodeTurn(await harness.resumeSession(), openCodeTurn('Next turn', '2'));
          const put = !landed ? [] : [mode === 'default' ? 'triage' : 'plan', 'build'];
          assert.deepEqual({ beforeResume, next: outcome(next), throughNextTurn: order(harness.requests()) },
            { beforeResume: put, next: 'completed', throughNextTurn: [...put, 'prompt'] });
        } finally {
          gate.release();
          await harness.dispose();
        }
      });
    }
  }

  test(`an accepted selection still applies after a plan turn stopped while its plan switch was with the transport, on a ${kind} server: `
    + 'plan mode lands, and goes back to the member\'s choice', { timeout: 15_000 }, async () => {
    const gate = fetchGate((url, method) => url === `${path}/agent` && method === 'POST');
    const harness = await create(gate.fetch);
    try {
      const session = await harness.resumeSession();
      assert.deepEqual(await selectAgent(session), { status: 'completed' });
      gate.arm();
      const started = collectOpenCodeTurn(session, openCodeTurn('Will stop', '1', 'plan'));
      await gate.entered;
      assert.equal((await interrupt(session, '1')).status, 'completed');
      gate.release();
      assert.equal(outcome(await started), 'canceled');
      assert.deepEqual(order(harness.requests()), ['triage', 'plan', 'triage']);
      assert.equal(outcome(await collectOpenCodeTurn(session, openCodeTurn('Next turn', '2'))), 'completed');
      assert.deepEqual(order(harness.requests()), ['triage', 'plan', 'triage', 'prompt']);
    } finally {
      gate.release();
      await harness.dispose();
    }
  });

  test(`a plan turn stopped once plan mode landed, its model switch with the transport, on a ${kind} server, puts the agent back and keeps the `
    + 'model OpenCode took as the member\'s choice',
    { timeout: 15_000 }, async () => {
    const gate = fetchGate((url, method) => url === `${path}/model` && method === 'POST');
    const harness = await create(gate.fetch);
    try {
      const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'model', optionId: 'openai/gpt-6.1-terra' }]));
      gate.arm();
      const started = collectOpenCodeTurn(session, openCodeTurn('Will stop', '1', 'plan'));
      await gate.entered;
      assert.deepEqual(order(harness.requests()), ['plan']);
      assert.equal((await interrupt(session, '1')).status, 'completed');
      gate.release();
      assert.equal(outcome(await started), 'canceled');
      assert.deepEqual(order(harness.requests()), ['plan', 'build']);
      const beforeNextTurn = modelWrites(harness.requests());
      const next = await collectOpenCodeTurn(session, openCodeTurn('Next turn', '2'));
      assert.deepEqual({ beforeNextTurn, next: outcome(next), throughNextTurn: modelWrites(harness.requests()) },
        { beforeNextTurn: ['gpt-6.1-terra'], next: 'completed', throughNextTurn: ['gpt-6.1-terra'] });
    } finally {
      gate.release();
      await harness.dispose();
    }
  });

  test(`close overtaking a selection before its write, on a ${kind} server, abandons it unsent and reports it not applied`,
    { timeout: 15_000 }, async () => {
    const gate = fetchGate((url, method) => url === path && method === 'GET', { replyFirst: true });
    const harness = await create(gate.fetch);
    try {
      const session = await harness.resumeSession();
      // Under the model sentinel the runtime's admission listing reads the live session first: the gate holds the selection's own read.
      gate.arm(1);
      const selecting = selectAgent(session) as Promise<{ status: string; error?: { code: string } }>;
      await gate.entered;
      assert.deepEqual(order(harness.requests()), [], 'the selection reached its first read only');
      const closing = session.close({ reason: 'idle' });
      gate.release();
      const [selection] = await Promise.all([selecting, closing]);
      assert.deepEqual(order(harness.requests()), []);
      assert.deepEqual({ status: selection.status, code: selection.error?.code }, { status: 'failed', code: 'opencode_provider_session_closed' });
    } finally {
      gate.release();
      await harness.dispose();
    }
  });
}
