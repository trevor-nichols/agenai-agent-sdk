// ------------------------------------------------------------------------------------------------
//                closeJoin.test.ts - Codex's review 38 A, shape 1, and review 29 A: disposal joins every close asked after it began, and keeps what it needs until it ends (item 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentProviderConversationId, parseAgentProviderHistoryAnchor, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration, openCodeSyntheticTurn,
  openCodeTurn } from './support/harness.js';
import { interruptible, settle, started } from './support/interruptibleTurn.js';
import { RECORDED, SESSION_PATH, selection } from './support/lifecycleScene.js';
import { alive } from './support/processes.js';

const nativeFetch = globalThis.fetch;

test('Codex review 38 A, shape 1: dispose() just before close(), the spawned OpenCode gone: the close starts it again, restores, and disposal waits for it', { timeout: 30_000 }, async () => {
  const seen: string[] = [];
  const harness = await createOpenCodeHarness(RECORDED as never, { native: true, options: { limits: { serverStartTimeoutMs: 1_250 },
    onDiagnostic: (entry) => { seen.push(entry.reasonCode); } } });
  const pids = () => harness.requests().filter((row) => row.kind === 'launch' || row.kind === 'tool').map((row) => row.pid as number);
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    for (const pid of pids().filter(alive)) process.kill(pid, 'SIGKILL');
    const disposal = settle(harness.instance.dispose());
    const closed = settle(session.close({ reason: 'idle' }));
    assert.deepEqual({ closed: await closed, disposal: await disposal, notRestored: seen.includes('opencode_settings_not_restored'), running: pids().filter(alive) },
      { closed: 'closed', disposal: 'closed', notRestored: false, running: [] });
    assert.ok(pids().length > 1, 'close started OpenCode again');
  } finally {
    for (const pid of pids().filter(alive)) process.kill(pid, 'SIGKILL');
    await harness.dispose();
  }
});

const FORK = 'ses_forked00000038';
/** Branching through a turn OpenCode finished, then starting one it ends only once interrupted. */
const SCENE = { ...RECORDED, forkSessionId: FORK, events: [[...openCodeSyntheticTurn([], 'msg_turn_one'), ...interruptible('msg_turn_two')[0]!]],
  messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_turn_one', type: 'user' }, { id: 'msg_answer_one', type: 'assistant' }, { id: 'msg_idle_one', type: 'idle' }] } };

test('Codex review 38 A, shape 1: a close retried while disposal still closes another session keeps the instance until it ends: disposal ends after it', { timeout: 30_000 }, async () => {
  let [refusing, holdingRestore, holdingRetry] = [true, false, false];
  let restored!: () => void;
  const released = new Promise<void>((resolve) => { restored = resolve; });
  const harness = await createOpenCodeAttachHarness(SCENE as never, { options: {
    limits: { serverStartTimeoutMs: 6_000, requestTimeoutMs: 6_000 },
    async fetch(url, init) {
      const path = new URL(String(url)).pathname;
      // The branch's agent restored late, so disposal is still closing it when the application asks its first close again.
      if (holdingRestore && init?.method === 'POST' && path === `/api/session/${FORK}/agent`) { holdingRestore = false; await delay(2_000); restored(); }
      if (init?.method === 'POST' && path === `${SESSION_PATH}/interrupt`) {
        if (refusing) return new Response(JSON.stringify({ error: 'conflict' }), { status: 409, headers: { 'content-type': 'application/json' } });
        if (holdingRetry) { holdingRetry = false; await delay(3_000); }
      }
      return nativeFetch(url, init);
    },
  } });
  let outputs: AsyncIterator<unknown> | undefined;
  try {
    const session = await harness.resumeSession();
    const anchor = String((await collectOpenCodeTurn(session, openCodeTurn('Work', '1'))).events.at(-1)?.providerRefs?.historyAnchor);
    const branching = harness.instance.adapter.branching;
    if (branching.kind !== 'through_turn') throw new Error('OpenCode branches through a turn');
    const branched = await branching.branchSession({ sessionId: parseAgentSessionId('opencode-branch-38'), workingDirectory: harness.workspace,
      configuration: openCodeSelectedConfiguration(), onBindingCreated: () => undefined,
      source: { sessionId: OPENCODE_TEST_SESSION_ID, binding: { conversationId: parseAgentProviderConversationId(OPENCODE_TEST_SESSION) },
        throughTurn: { turnId: parseAgentTurnId('1'), historyAnchor: parseAgentProviderHistoryAnchor(anchor) } } });
    assert.equal((await selection(branched, 'agent', 'triage')).status, 'completed');
    outputs = await started(session as never, 'Wait for interruption', '2');
    holdingRestore = true;
    let ended = false;
    const disposal = settle(harness.instance.dispose()).finally(() => { ended = true; });
    // Disposal's close of the running session is refused at once; the application then asks it again.
    await delay(1_000);
    [refusing, holdingRetry] = [false, true];
    const retried = settle(session.close({ reason: 'idle' }));
    // The branch's close ends once its restore is answered; the retried close is held a second and more after it.
    await released;
    await delay(500);
    const waiting = !ended;
    assert.deepEqual({ waiting, retried: await retried }, { waiting: true, retried: 'closed' }, 'disposal ended before the close asked after it began');
    await disposal;
  } finally {
    [refusing, holdingRestore, holdingRetry] = [false, false, false];
    await Promise.resolve(outputs?.return?.()).catch(() => undefined);
    await harness.dispose();
  }
});

test('Codex review 38 A, shape 1, spawned: a close retried while disposal still closes another session, its OpenCode lost between servers, starts it again and restores', { timeout: 30_000 }, async () => {
  let [refusing, refusingStart, holdingRestore, holdingRetry] = [true, false, false, false];
  let restored!: () => void;
  const released = new Promise<void>((resolve) => { restored = resolve; });
  const harness = await createOpenCodeHarness(SCENE as never, { native: true, options: {
    limits: { serverStartTimeoutMs: 6_000, requestTimeoutMs: 6_000 },
    async fetch(url, init) {
      const path = new URL(String(url)).pathname;
      if (holdingRestore && init?.method === 'POST' && path === `/api/session/${FORK}/agent`) { holdingRestore = false; await delay(2_000); restored(); }
      // Disposal's close of the running session: its interrupt refused, so its OpenCode is stopped, and its start again refused.
      if (refusing && init?.method === 'POST' && path === `${SESSION_PATH}/interrupt`) {
        return new Response(JSON.stringify({ error: 'conflict' }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      if (refusingStart && path === '/api/info') return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403, headers: { 'content-type': 'application/json' } });
      // The retried close's first OpenCode lost once disposal could have moved on: no server of the instance runs then.
      if (holdingRetry && path === '/api/info') {
        holdingRetry = false;
        await released;
        await delay(300);
        process.kill(harness.requests().filter((row) => row.kind === 'launch').at(-1)!.pid as number, 'SIGKILL');
      }
      return nativeFetch(url, init);
    },
  } });
  const pids = () => harness.requests().filter((row) => row.kind === 'launch' || row.kind === 'tool').map((row) => row.pid as number);
  let outputs: AsyncIterator<unknown> | undefined;
  try {
    const session = await harness.resumeSession();
    const anchor = String((await collectOpenCodeTurn(session, openCodeTurn('Work', '1'))).events.at(-1)?.providerRefs?.historyAnchor);
    const branching = harness.instance.adapter.branching;
    if (branching.kind !== 'through_turn') throw new Error('OpenCode branches through a turn');
    const branched = await branching.branchSession({ sessionId: parseAgentSessionId('opencode-branch-38'), workingDirectory: harness.workspace,
      configuration: openCodeSelectedConfiguration(), onBindingCreated: () => undefined,
      source: { sessionId: OPENCODE_TEST_SESSION_ID, binding: { conversationId: parseAgentProviderConversationId(OPENCODE_TEST_SESSION) },
        throughTurn: { turnId: parseAgentTurnId('1'), historyAnchor: parseAgentProviderHistoryAnchor(anchor) } } });
    for (const opened of [session, branched]) assert.equal((await selection(opened, 'agent', 'triage')).status, 'completed');
    outputs = await started(session as never, 'Wait for interruption', '2');
    [holdingRestore, refusingStart] = [true, true];
    let ended = false;
    const disposal = settle(harness.instance.dispose()).finally(() => { ended = true; });
    await delay(1_000);
    assert.equal(await Promise.race([disposal, delay(0, 'pending')]), 'pending', 'disposal still closes the branch');
    [refusing, refusingStart, holdingRetry] = [false, false, true];
    const retried = settle(session.close({ reason: 'idle' }));
    assert.equal(await retried, 'closed', 'disposal ended before the close asked after it began, which could not start OpenCode again');
    assert.equal(ended, false, 'disposal waited for the retried close');
    await disposal;
    assert.deepEqual(pids().filter(alive), [], 'disposal waited for every OpenCode it started');
  } finally {
    [refusing, refusingStart, holdingRestore, holdingRetry] = [false, false, false, false];
    await Promise.resolve(outputs?.return?.()).catch(() => undefined);
    for (const pid of pids().filter(alive)) process.kill(pid, 'SIGKILL');
    await harness.dispose();
  }
});

// Review 29 A: the adapter's join observed. A close retried while disposal runs, its first attempt's settings write
// already sent and unanswered: disposal waits for the retry, which restores the agent once the write is answered.
test('review 29 A: disposal keeps the attachment for a close retried while its first attempt\'s settings write is still unanswered', { timeout: 15_000 }, async () => {
  const LATE = 'ses_review29_late_join';
  const [selectionEntered, branchEntered, releaseSelection, releaseBranch] = [0, 1, 2, 3].map(() => Promise.withResolvers<void>());
  let [armSelection, armBranch] = [false, false];
  const scene = { ...RECORDED, forkSessionId: LATE, events: [openCodeSyntheticTurn([], 'msg_turn_join')],
    messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_turn_join', type: 'user' }, { id: 'msg_answer_join', type: 'assistant' }, { id: 'msg_idle_join', type: 'idle' }] } };
  const harness = await createOpenCodeAttachHarness(scene as never, { options: {
    limits: { serverStartTimeoutMs: 850, requestTimeoutMs: 6_000 },
    async fetch(url, init) {
      const path = new URL(String(url)).pathname;
      const response = await nativeFetch(url, init);
      if (init?.method === 'POST' && path === `${SESSION_PATH}/agent` && armSelection) {
        armSelection = false;
        selectionEntered!.resolve();
        await releaseSelection!.promise;
      }
      if (init?.method === 'POST' && path === `/api/session/${LATE}/agent` && armBranch) {
        armBranch = false;
        branchEntered!.resolve();
        await releaseBranch!.promise;
      }
      return response;
    },
  } });
  try {
    const first = await harness.resumeSession();
    const anchor = String((await collectOpenCodeTurn(first, openCodeTurn('Establish a branch point', '1'))).events.at(-1)?.providerRefs?.historyAnchor);
    const branching = harness.instance.adapter.branching;
    if (branching.kind !== 'through_turn') throw new Error('OpenCode branches through a turn');
    const branch = await branching.branchSession({ sessionId: parseAgentSessionId('opencode-review29-branch'), workingDirectory: harness.workspace,
      configuration: openCodeSelectedConfiguration(), onBindingCreated: () => undefined,
      source: { sessionId: OPENCODE_TEST_SESSION_ID, binding: { conversationId: parseAgentProviderConversationId(OPENCODE_TEST_SESSION) },
        throughTurn: { turnId: parseAgentTurnId('1'), historyAnchor: parseAgentProviderHistoryAnchor(anchor) } } });
    assert.equal((await selection(branch, 'agent', 'triage')).status, 'completed');
    armSelection = true;
    void selection(first, 'agent', 'triage').catch(() => undefined);
    await selectionEntered!.promise;
    const firstClose = settle(first.close({ reason: 'idle' }));
    await delay(450);
    armBranch = true;
    const disposal = settle(harness.instance.dispose());
    await branchEntered!.promise;
    assert.equal(await firstClose, 'opencode_close_deadline_exceeded');
    const retry = settle(first.close({ reason: 'idle' }));
    releaseBranch!.resolve();
    const retained = await Promise.race([disposal, delay(250, 'pending')]);
    releaseSelection!.resolve();
    const result = await retry;
    await disposal;
    const persisted = await (await nativeFetch(new URL(SESSION_PATH, harness.server().url))).json() as { data: { agent: string } };
    assert.deepEqual({ retained, result, agent: persisted.data.agent }, { retained: 'pending', result: 'closed', agent: 'build' });
  } finally {
    releaseSelection!.resolve();
    releaseBranch!.resolve();
    await harness.dispose().catch(() => undefined);
  }
});
