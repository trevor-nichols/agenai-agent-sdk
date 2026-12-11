// ------------------------------------------------------------------------------------------------
//                nativeCapabilities.test.ts - OpenCode's fork, revert and image steering, as the installed OpenCode offers them (D29)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentProviderConversationId, parseAgentProviderHistoryAnchor,
  parseAgentSessionId, parseAgentTurnId, type AgentSessionBinding } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { OpenCodeScriptedScenario } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, type OpenCodeHarness, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID,
  openCodeResumableSession, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn, select, until } from './support/harness.js';

const ROOT = OPENCODE_TEST_SESSION;
const FORK = 'ses_forked00000001';
/** OpenCode's own message list for the session after two turns: each prompt, its answer and the execution's end. */
const MESSAGES = [{ id: 'msg_turn_one', type: 'user' }, { id: 'msg_answer_one', type: 'assistant' }, { id: 'msg_idle_one', type: 'idle' },
  { id: 'msg_turn_two', type: 'user' }, { id: 'msg_answer_two', type: 'assistant' }, { id: 'msg_idle_two', type: 'idle' }];
const TWO_TURNS = [...openCodeSyntheticTurn([], 'msg_turn_one'), ...openCodeSyntheticTurn([], 'msg_turn_two')];

const writes = (harness: OpenCodeHarness, suffix: string) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method !== 'GET' && String(entry.path).endsWith(suffix))
  .map((entry) => [entry.method, entry.body ?? null]);

async function twoTurns(scenario: Partial<OpenCodeScriptedScenario> = {}) {
  // OpenCode keeps its sessions on disk: every server the provider starts, the branch's included, holds the root session.
  const harness = await createOpenCodeHarness({ events: [TWO_TURNS], sessions: openCodeResumableSession(), messages: { [ROOT]: MESSAGES },
    forkSessionId: FORK, ...scenario });
  const session = await harness.createSession();
  const anchors: string[] = [];
  for (const turn of ['1', '2']) {
    const { events } = await collectOpenCodeTurn(session, openCodeTurn('Work', turn));
    const end = events.at(-1);
    assert.equal(end?.type === 'turn.completed' ? end.payload.outcome : undefined, 'completed');
    anchors.push(String(end?.providerRefs?.historyAnchor));
  }
  return { harness, session, anchors };
}

function branch(harness: OpenCodeHarness, turnId: string, historyAnchor: string, bindings: AgentSessionBinding[], signal?: AbortSignal) {
  const branching = harness.instance.adapter.branching;
  assert.equal(branching.kind, 'through_turn');
  if (branching.kind !== 'through_turn') throw new Error('unreachable');
  return Promise.resolve(branching.branchSession({ sessionId: parseAgentSessionId('opencode-branch-1'), workingDirectory: harness.workspace,
    configuration: openCodeSelectedConfiguration(), onBindingCreated: (binding) => { bindings.push(binding); }, ...(signal ? { signal } : {}),
    source: { sessionId: OPENCODE_TEST_SESSION_ID, binding: { conversationId: parseAgentProviderConversationId(ROOT) },
      throughTurn: { turnId: parseAgentTurnId(turnId), historyAnchor: parseAgentProviderHistoryAnchor(historyAnchor) } } }));
}

test('each turn publishes its prompt as the history anchor, and a branch through an earlier turn is OpenCode\'s fork before the next prompt', async () => {
  const { harness, anchors } = await twoTurns();
  try {
    assert.deepEqual(anchors, ['msg_turn_one', 'msg_turn_two']);
    const bindings: AgentSessionBinding[] = [];
    const branched = await branch(harness, '1', anchors[0]!, bindings);
    assert.deepEqual(writes(harness, '/fork'), [['POST', { before: 'msg_turn_two' }]]);
    assert.deepEqual(bindings.map((binding) => binding.conversationId), [FORK]);
    assert.equal(branched.binding.conversationId, FORK);
    await branched.close({ reason: 'idle' });
    await branch(harness, '2', anchors[1]!, []);
    assert.deepEqual(writes(harness, '/fork').at(-1), ['POST', {}], 'a branch through the last turn copies the whole history');
  } finally {
    await harness.dispose();
  }
});

test('a forked session carries the application\'s session marker, written with OpenCode\'s own session update', async () => {
  const harness = await createOpenCodeHarness({ events: [TWO_TURNS], sessions: openCodeResumableSession(), messages: { [ROOT]: MESSAGES }, forkSessionId: FORK },
    { options: { sessionMarker: { write: () => ({ owner: 'application' }), check: () => undefined } } });
  try {
    const session = await harness.createSession();
    const { events } = await collectOpenCodeTurn(session, openCodeTurn('Work', '1'));
    await branch(harness, '1', String(events.at(-1)?.providerRefs?.historyAnchor), []);
    assert.deepEqual(writes(harness, `/api/session/${FORK}`), [['PATCH', { metadata: { owner: 'application' } }]]);
  } finally {
    await harness.dispose();
  }
});

test('a forked session whose marker OpenCode never stored is refused: the marker is checked as OpenCode reports it, not as sent', async () => {
  const marker = { write: () => ({ owner: 'application' }), check: (metadata: unknown) => {
    if ((metadata as { owner?: unknown } | undefined)?.owner !== 'application') throw new Error('not this application\'s session');
  } };
  const harness = await createOpenCodeHarness({ events: [TWO_TURNS], sessions: openCodeResumableSession({ owner: 'application' }), messages: { [ROOT]: MESSAGES },
    forkSessionId: FORK, metadataUpdates: 'ignored' }, { options: { sessionMarker: marker } });
  try {
    const session = await harness.createSession();
    const { events } = await collectOpenCodeTurn(session, openCodeTurn('Work', '1'));
    await assert.rejects(branch(harness, '1', String(events.at(-1)?.providerRefs?.historyAnchor), []),
      (error: unknown) => JSON.stringify(error, Object.getOwnPropertyNames(error)).includes('opencode_session_marker_refused'));
  } finally {
    await harness.dispose();
  }
});

test('aborting a branch ends its wait for the routes OpenCode advertises at once, the document\'s read still unanswered', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [TWO_TURNS], sessions: openCodeResumableSession(), messages: { [ROOT]: MESSAGES },
    forkSessionId: FORK, openapi: 'held' }, { options: { limits: { requestTimeoutMs: 5_000 } } });
  const documentReads = () => harness.requests().filter((entry) => entry.kind === 'request' && entry.path === '/openapi.json').length;
  try {
    const session = await harness.createSession();
    const { events } = await collectOpenCodeTurn(session, openCodeTurn('Work', '1'));
    const aborting = new AbortController();
    const bindings: AgentSessionBinding[] = [];
    const before = documentReads();
    const branched = branch(harness, '1', String(events.at(-1)?.providerRefs?.historyAnchor), bindings, aborting.signal)
      .then(() => 'bound', (error: unknown) => error);
    // The branch's server is up and the fork asks what it offers: the document's read is sent, and held.
    await until(() => documentReads() > before, 'the branch\'s document read', 800);
    await delay(200);
    const aborted = performance.now();
    aborting.abort();
    const outcome = await branched;
    assert.ok(performance.now() - aborted < 1_000, `the branch ended ${Math.round(performance.now() - aborted)} ms after its abort`);
    assert.notEqual(outcome, 'bound');
    assert.deepEqual([writes(harness, '/fork'), bindings], [[], []]);
  } finally {
    await harness.dispose();
  }
});

test('a branch is refused, creating nothing, when this OpenCode does not publish its fork or no longer holds the turn', async () => {
  for (const [scenario, anchor] of [[{ unadvertised: ['POST /api/session/{sessionID}/fork'] }, 'msg_turn_one'], [{}, 'msg_reverted']] as const) {
    const { harness } = await twoTurns(scenario);
    try {
      const bindings: AgentSessionBinding[] = [];
      await assert.rejects(branch(harness, '1', anchor, bindings));
      assert.deepEqual([writes(harness, '/fork'), bindings], [[], []]);
    } finally {
      await harness.dispose();
    }
  }
});

async function operate(session: AgentProviderSession, operationId: string) {
  assert.equal(session.operations.kind, 'supported');
  if (session.operations.kind !== 'supported') throw new Error('unreachable');
  return session.operations.invokeOperation({ observationTurnId: parseAgentTurnId(`operation-${operationId}`),
    invocation: { invocationId: parseAgentOperationInvocationId(`invoke-${operationId}-${Math.random()}`), operationId: parseAgentOperationId(operationId),
      expectedRevision: 1, values: [] } });
}

test('OpenCode\'s revert: stage the last turn, then one earlier, undo, stage again and keep, as OpenCode\'s own revert routes', async () => {
  const { harness, session } = await twoTurns();
  try {
    assert.equal(session.operations.kind, 'supported');
    if (session.operations.kind !== 'supported') return;
    assert.deepEqual((await session.operations.listOperations()).operations.map((operation) => operation.operationId),
      ['compact-session', 'keep-revert', 'revert-last-turn', 'undo-revert']);
    const statuses = [];
    for (const operation of ['revert-last-turn', 'revert-last-turn', 'revert-last-turn', 'undo-revert', 'revert-last-turn', 'keep-revert', 'revert-last-turn']) {
      const result = await operate(session, operation);
      statuses.push(result.status === 'failed' ? `failed ${result.error?.code}` : result.status);
    }
    assert.deepEqual(statuses, ['completed', 'completed', 'failed opencode_revert_nothing', 'completed', 'completed', 'completed', 'completed']);
    assert.deepEqual(writes(harness, '/revert/stage').map(([, body]) => (body as { messageID: string }).messageID),
      ['msg_turn_two', 'msg_turn_one', 'msg_turn_two', 'msg_turn_one'], 'each stage restores files and moves one turn earlier; after keep, turn one is the last');
    assert.deepEqual(writes(harness, '/revert/stage').map(([, body]) => (body as { files: boolean }).files), [true, true, true, true]);
    assert.deepEqual([writes(harness, '/revert').length, writes(harness, '/revert/commit').length], [1, 1]);
  } finally {
    await harness.dispose();
  }
});

test('a revert this OpenCode does not publish fails without calling it', async () => {
  const { harness, session } = await twoTurns({ unadvertised: ['POST /api/session/{sessionID}/revert/stage'] });
  try {
    const result = await operate(session, 'revert-last-turn');
    assert.deepEqual([result.status, result.error?.code], ['failed', 'opencode_operation_unavailable']);
    assert.deepEqual(writes(harness, '/revert/stage'), []);
  } finally {
    await harness.dispose();
  }
});

test('a steer carries images to OpenCode as its prompt does, in OpenCode\'s own steer delivery', async () => {
  // OpenCode takes the steer into the running turn.
  const harness = await createOpenCodeHarness({ steered: true, events: [openCodeSyntheticTurn([
    { gate: 'steer', event: { type: 'session.inbox.enqueued', data: { sessionID: ROOT, inboxID: 'msg_peer_steer', item: { type: 'user' } } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID: ROOT, inboxID: 'msg_peer_steer' } } },
  ])] });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  try {
    const path = join(harness.root, 'steer.png');
    writeFileSync(path, png);
    const session = await harness.createSession();
    const execution = session.startTurn(openCodeTurn('Work'));
    let steered = false;
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      if (!steered && output.event.type === 'turn.started' && session.steering.kind === 'supported') {
        steered = true;
        assert.deepEqual(await session.steering.steerTurn({ turnId: execution.turnId, parts: [{ type: 'text', text: 'Also this' },
          { type: 'image', source: { type: 'local_file', path, mediaType: 'image/png', byteSize: png.byteLength, widthPixels: 1, heightPixels: 1,
            sha256: createHash('sha256').update(png).digest('hex') } }] }), { status: 'delivered' });
      }
      if (output.event.type === 'request.opened') await execution.resolveRequest({ resolution: select(output.event.payload.request, 'once') });
    }
    const steer = harness.requests().filter((entry) => entry.path === `/api/session/${ROOT}/prompt`).at(-1)?.body;
    assert.deepEqual([steer?.delivery, steer?.text, steer?.files?.length, String(steer?.files?.[0]?.uri).startsWith('data:image/png;base64,')],
      ['steer', 'Also this', 1, true]);
  } finally {
    await harness.dispose();
  }
});

test('a steer with images is rejected, writing nothing, while the session\'s OpenCode model lists no image input', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], steered: true });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  try {
    const path = join(harness.root, 'steer.png');
    writeFileSync(path, png);
    const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'model', optionId: 'opencode/big-pickle' }]));
    const execution = session.startTurn(openCodeTurn('Work'));
    const results: unknown[] = [];
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      if (!results.length && output.event.type === 'item.completed' && session.steering.kind === 'supported') {
        results.push(await session.steering.steerTurn({ turnId: execution.turnId, parts: [{ type: 'text', text: 'Also this' },
          { type: 'image', source: { type: 'local_file', path, mediaType: 'image/png', byteSize: png.byteLength, widthPixels: 1, heightPixels: 1,
            sha256: createHash('sha256').update(png).digest('hex') } }] }));
      }
      if (output.event.type === 'request.opened') await execution.resolveRequest({ resolution: select(output.event.payload.request, 'once') });
    }
    assert.deepEqual(results.map((result) => (result as { error?: { code: string } }).error?.code), ['opencode_image_input_unadvertised']);
    assert.equal(harness.requests().filter((entry) => entry.path === `/api/session/${ROOT}/prompt`).length, 1);
  } finally {
    await harness.dispose();
  }
});
