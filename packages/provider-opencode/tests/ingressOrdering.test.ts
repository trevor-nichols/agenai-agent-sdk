import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn, until } from './support/harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './support/outputProtection.js';
import { createIngressHarness } from './support/ingressHarness.js';
import { createTransport } from './support/transport.js';

const ROOT = OPENCODE_TEST_SESSION;
const CHILD = 'ses_ordered_child_0001';
const LOOKED_UP_CHILD = 'ses_ordered_lookup_0001';

const native = (type: string, data: Readonly<Record<string, unknown>>): OpenCodeRecordedEvent => ({ event: { type, data } });
const part = (sessionID: string) => ({ sessionID, assistantMessageID: `msg_ingress_${sessionID}`, ordinal: 0 });
const textStart = (sessionID: string) => native('session.text.started', part(sessionID));
const delta = (sessionID: string, value: string) => native('session.text.delta', { ...part(sessionID), delta: value });
const childStarted = [
  native('session.created', { sessionID: CHILD, parentID: ROOT, title: 'Background child' }),
  native('session.execution.started', { sessionID: CHILD }),
  textStart(CHILD),
];
const marker = (inboxID: string) => native('session.inbox.delivered', { sessionID: ROOT, inboxID });
const sent = (requests: readonly Readonly<Record<string, unknown>>[], inboxID: string) =>
  requests.some((entry) => entry.kind === 'delivered' && entry.inboxID === inboxID);
const sequence = (count: number) => Array.from({ length: count }, (_, index) => '0123456789abcdefghijklmnopqrstuvwxyz'[index % 36]!);
const chars = (events: readonly AgentEvent[]) => ofType(events, 'content.delta')
  .flatMap((event) => Array.from(event.payload.delta, (value) => [event.providerRefs?.conversationId, value]));
const end = (events: readonly AgentEvent[]) => ofType(events, 'turn.completed').map((event) => event.payload.outcome);

async function pauseAfterStart(session: AgentProviderSession, turn: string) {
  const events: AgentEvent[] = [];
  const iterator = session.startTurn(openCodeTurn('Work', turn)).outputs[Symbol.asyncIterator]();
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
    if (next.value.kind !== 'event') continue;
    events.push(next.value.event);
    if (next.value.event.type === 'turn.started') break;
  }
  assert.deepEqual(events.map((event) => event.type), ['turn.started']);
  return {
    events,
    async finish() {
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
        if (next.value.kind === 'event') events.push(next.value.event);
      }
      return events;
    },
    async close() { await iterator.return?.(); },
  };
}

test('a paused turn resumes all 4,500 one-character deltas in order and completes', async () => {
  const expected = sequence(4_500);
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    textStart(ROOT), ...expected.map((value) => delta(ROOT, value)), marker('msg_flood_sent'),
  ])] });
  try {
    const paused = await pauseAfterStart(await harness.createSession(), '1');
    try {
      await until(() => sent(harness.requests(), 'msg_flood_sent'), 'OpenCode to send the 4,500 deltas');
      await delay(150);
      const events = await paused.finish();
      assert.deepEqual(chars(events), expected.map((value) => [ROOT, value]));
      assert.deepEqual(end(events), ['completed']);
    } finally {
      await paused.close();
    }
  } finally {
    await harness.dispose();
  }
});

test('a background child publishes all 555 idle deltas and its next live delta on the next turn', async () => {
  const idle = sequence(555);
  const harness = await createOpenCodeHarness({ events: [[
    ...openCodeSyntheticTurn(childStarted, 'msg_child_first'),
    ...idle.map((value) => delta(CHILD, value)), marker('msg_child_idle_sent'),
    ...openCodeSyntheticTurn([delta(CHILD, '!')], 'msg_child_second'),
  ]] });
  try {
    const session = await harness.createSession();
    assert.deepEqual(end(await runOpenCodeTurn(session, openCodeTurn('Delegate', '1'))), ['completed']);
    await until(() => sent(harness.requests(), 'msg_child_idle_sent'), 'OpenCode to send its idle child deltas');
    await delay(75);
    const events = await runOpenCodeTurn(session, openCodeTurn('Continue', '2'));
    assert.equal(chars(events).map(([, value]) => value).join(''), `${idle.join('')}!`);
    assert.deepEqual(end(events), ['completed']);
  } finally {
    await harness.dispose();
  }
});

test('a delayed child lookup holds its place ahead of later root text', async () => {
  const releaseLookup = Promise.withResolvers<void>();
  const transport = createTransport({}, async (input, init) => {
    const response = await fetch(input, init);
    if (String(input).includes(`/api/session/${LOOKED_UP_CHILD}`)) await releaseLookup.promise;
    return response;
  });
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    textStart(LOOKED_UP_CHILD), delta(LOOKED_UP_CHILD, 'C'), native('session.text.ended', part(LOOKED_UP_CHILD)),
    textStart(ROOT), delta(ROOT, 'R'),
  ])], unlisted: [LOOKED_UP_CHILD], sessions: { [LOOKED_UP_CHILD]: { id: LOOKED_UP_CHILD, parentID: ROOT, title: 'Child' } } },
  { options: { fetch: transport.fetch } });
  try {
    const session = await harness.createSession();
    const events: AgentEvent[] = [];
    const result = (async () => {
      for await (const output of session.startTurn(openCodeTurn('Work')).outputs) if (output.kind === 'event') events.push(output.event);
    })();
    try {
      await until(() => transport.events.some((event) => (event.data as Record<string, unknown>).delta === 'R'), 'OpenCode to send root text');
      await delay(75);
      assert.deepEqual(chars(events), [], 'root text cannot publish while the earlier child lookup is pending');
    } finally {
      releaseLookup.resolve();
      await result;
    }
    assert.deepEqual(chars(events), [[LOOKED_UP_CHILD, 'C'], [ROOT, 'R']]);
    assert.deepEqual(end(events), ['completed']);
  } finally {
    releaseLookup.resolve();
    await harness.dispose();
  }
});

test('an attached shutdown warns only for this session directory', async () => {
  const transport = createTransport({ after(event) {
    if (event.type !== 'session.inbox.delivered') return [];
    const inbox = (event.data as Record<string, unknown>).inboxID;
    const location = { directory: inbox === 'msg_this_workspace' ? directory : `${directory}/other` };
    return [{ type: 'location.shutdown', location, data: {} }];
  } });
  const harness = await createOpenCodeAttachHarness({ events: [
    openCodeSyntheticTurn([], 'msg_other_workspace'), openCodeSyntheticTurn([], 'msg_this_workspace'),
  ] }, { options: { fetch: transport.fetch } });
  const directory = harness.workspace;
  try {
    const session = await harness.createSession();
    const other = await runOpenCodeTurn(session, openCodeTurn('Continue here', '1'));
    const ours = await runOpenCodeTurn(session, openCodeTurn('Continue here', '2'));
    const warnings = (events: readonly AgentEvent[]) => ofType(events, 'runtime.warning')
      .map((event) => [event.payload.code, event.providerRefs?.conversationId]);
    assert.deepEqual([warnings(other), warnings(ours)], [[], [['opencode_location_shutdown', ROOT]]]);
    assert.deepEqual([end(other), end(ours)], [['completed'], ['completed']]);
  } finally {
    await harness.dispose();
  }
});

test('idle, startup, attribution and live ingress share one order at the frame bound', async () => {
  const limits = { maximumItems: 3 };
  const idle = sequence(555);
  const releaseLookup = Promise.withResolvers<void>();
  const transport = createTransport({}, async (input, init) => {
    const response = await fetch(input, init);
    if (String(input).includes(`/api/session/${LOOKED_UP_CHILD}`)) await releaseLookup.promise;
    return response;
  });
  const harness = await createIngressHarness({ steered: true, unlisted: [LOOKED_UP_CHILD], sessions: {
    [LOOKED_UP_CHILD]: { id: LOOKED_UP_CHILD, parentID: ROOT, title: 'Lookup child' },
  }, events: [[
    ...openCodeSyntheticTurn(childStarted, 'msg_matrix_first'),
    ...idle.map((value) => delta(CHILD, value)), marker('msg_matrix_idle_sent'),
    ...openCodeSyntheticTurn([textStart(LOOKED_UP_CHILD), delta(LOOKED_UP_CHILD, 'L'),
      textStart(ROOT), delta(ROOT, 'R'),
      { ...delta(CHILD, '!'), gate: 'steer' }, marker('msg_peer_steer'), marker('msg_matrix_live_sent')], 'msg_matrix_second'),
  ]] }, { limits, options: { fetch: transport.fetch, limits: { eventSilenceMs: 1_000 } } });
  try {
    const session = await harness.createSession();
    assert.deepEqual(end(await runOpenCodeTurn(session, openCodeTurn('Delegate', '1'))), ['completed']);
    await until(() => sent(harness.server.requests(), 'msg_matrix_idle_sent'), 'the scripted idle backlog');
    const paused = await pauseAfterStart(session, '2');
    const abort = new AbortController();
    try {
      if (session.steering.kind !== 'supported') assert.fail('steering is supported');
      const steering = Promise.resolve(session.steering.steerTurn({ turnId: parseAgentTurnId('2'), parts: [{ type: 'text', text: 'Continue' }], signal: abort.signal }));
      await until(() => sent(harness.server.requests(), 'msg_matrix_live_sent'), 'the scripted startup and live backlog');
      const unsettled = await Promise.race([steering, delay(1_150, 'pending')]);
      assert.deepEqual(unsettled, { status: 'delivery_uncertain', error: { code: 'opencode_steer_unconfirmed',
        message: 'OpenCode did not confirm whether the steer reached the turn.', category: 'unknown', recovery: { kind: 'unknown' } } });
      const finished = paused.finish();
      await until(() => harness.server.requests().some((entry) => entry.path === `/api/session/${LOOKED_UP_CHILD}`), 'child ancestry lookup');
      releaseLookup.resolve();
      const events = await finished;
      await session.close({ reason: 'shutdown' });
      assert.deepEqual(harness.server.requests().filter((entry) => entry.method === 'DELETE').map((entry) => entry.path), []);
      assert.deepEqual(chars(events), [...idle.map((value) => [CHILD, value]), [LOOKED_UP_CHILD, 'L'], [ROOT, 'R'], [CHILD, '!']]);
      assert.deepEqual(end(events), ['completed']);
    } finally {
      abort.abort();
      releaseLookup.resolve();
      await paused.close();
    }
  } finally {
    releaseLookup.resolve();
    await harness.dispose();
  }
});

test('a manual compaction passes over child deltas for the next turn, even when they exceed the ingress limit', async () => {
  const inboxID = 'msg_ingress_compaction';
  const child = sequence(12);
  const harness = await createIngressHarness({ events: [[
    ...openCodeSyntheticTurn(childStarted, 'msg_before_compaction'),
    { ...native('session.inbox.enqueued', { sessionID: ROOT, inboxID, item: { type: 'compaction' } }), gate: 'compact' },
    native('session.execution.started', { sessionID: ROOT }), marker(inboxID),
    native('session.compaction.started', { sessionID: ROOT, reason: 'manual', inputID: inboxID }),
    ...child.map((value) => delta(CHILD, value)),
    native('session.compaction.ended', { sessionID: ROOT, reason: 'manual' }),
    native('session.execution.succeeded', { sessionID: ROOT }), marker('msg_compaction_finished'),
    ...openCodeSyntheticTurn([delta(CHILD, '!')], 'msg_after_compaction'),
  ]] }, { limits: { maximumItems: 6 }, options: { fetch: async (input, init) => {
    const response = await fetch(input, init);
    if (new URL(String(input)).pathname.endsWith('/compact')) {
      await until(() => sent(harness.server.requests(), 'msg_compaction_finished'), 'OpenCode to end the compaction');
    }
    return response;
  } } });
  try {
    const session = await harness.createSession();
    assert.deepEqual(end(await runOpenCodeTurn(session, openCodeTurn('Delegate', '1'))), ['completed']);
    if (session.operations.kind !== 'supported') assert.fail('compaction is supported');
    const outputs: AgentProviderOutput[] = [];
    const result = await session.operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('compact-ingress'), operationId: parseAgentOperationId('compact-session'),
        expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('compact-observation'), onOutput: (output) => { outputs.push(output); },
    });
    assert.deepEqual(result, { invocationId: 'compact-ingress', status: 'accepted' });
    const operationEvents = outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
    assert.deepEqual(operationEvents.map((event) => event.type), ['item.started', 'item.completed', 'usage.observed']);
    assert.deepEqual(ofType(operationEvents, 'item.completed').map((event) => event.payload.status), ['failed']);
    assert.deepEqual(harness.server.requests().filter((entry) => entry.path === '/api/session/active').map((entry) => entry.method), []);
    const events = await runOpenCodeTurn(session, openCodeTurn('Continue', '2'));
    assert.deepEqual(chars(events), [...child, '!'].map((value) => [CHILD, value]));
    assert.deepEqual(end(events), ['completed']);
  } finally {
    await harness.dispose();
  }
});

test('close flushes every complete frame from one paused read before discarding its trailing fragment', async () => {
  const expected = sequence(4_298);
  const credential = 'opencode-split-close-credential';
  const diagnostics: OpenCodeDiagnostic[] = [];
  const burst = Promise.withResolvers<void>();
  const transport = createTransport({ after(event) {
    if (event.type !== 'session.text.started') return [];
    return [...expected, credential.slice(0, 18), credential.slice(18)].map((value) => delta(ROOT, value).event!);
  } });
  const withTrailingFragment: typeof fetch = async (input, init) => {
    const response = await transport.fetch(input, init);
    if (!String(input).endsWith('/api/event') || !response.body) return response;
    return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (chunk.length < 100_000) {
          controller.enqueue(chunk);
          return;
        }
        const fragment = Buffer.from('data: {"unfinished":"private trailing text');
        controller.enqueue(Buffer.concat([chunk, fragment]));
        burst.resolve();
      },
    })), { status: response.status, headers: response.headers });
  };
  const harness = await createIngressHarness({ events: [openCodeSyntheticTurn([textStart(ROOT)]).slice(0, -1)] },
    { limits: { maximumItems: 4_096 }, native: true, options: { fetch: withTrailingFragment, extraSecretValues: [credential],
      onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const session = await harness.createSession();
    const paused = await pauseAfterStart(session, '1');
    try {
      await burst.promise;
      await session.close({ reason: 'other' });
      const interrupts = harness.server.requests().filter((request) => request.path === `/api/session/${ROOT}/interrupt`);
      assert.deepEqual(interrupts.map((request) => request.method), ['POST']);
      // The turn the close cut short ends as the session's stop, its uncertainty the cause (`sessionStop.ts`).
      await assert.rejects(paused.finish(), (error: Error) => error.name === 'OpenCodeProviderSessionError'
        && (error as { reasonCode?: string }).reasonCode === 'opencode_provider_session_closed' && (error.cause as Error | undefined)?.name === 'ProviderTurnUncertaintyError');
      const text = chars(paused.events).map(([, value]) => value).join('');
      assert.equal(text.length, expected.length + '[REDACTED]'.length);
      assert.equal(text, expected.join('') + '[REDACTED]');
      assert.deepEqual(ofType(paused.events, 'item.completed').map((event) => event.payload.status), ['canceled']);
      assert.deepEqual(diagnostics, [{ reasonCode: 'opencode_event_fragment_discarded', exitCode: null, signal: null, stderrBytes: 0 }]);
    } finally {
      await paused.close();
    }
  } finally {
    await harness.dispose();
  }
});
