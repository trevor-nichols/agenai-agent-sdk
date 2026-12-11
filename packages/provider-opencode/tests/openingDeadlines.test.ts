// ------------------------------------------------------------------------------------------------
//                openingDeadlines.test.ts - One budget from an opening's first read, each caller's own cancellation (round 19 A items 1-3)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID, openCodeResumableSession, openCodeSelectedConfiguration, until } from './support/harness.js';
import { parseAgentProviderConversationId } from '@agen-ai/agent-protocol';
import { startedIn, timersDuring } from './support/timers.js';

const BUDGET_MS = 3_000;
const held = [{ delayMs: 600_000 }];

/** A harness whose requests are seen as the provider sends them (those `unreachable` names fail at the transport), and its diagnostics. */
async function harnessed(scenario: Readonly<Record<string, unknown>>, requestTimeoutMs = BUDGET_MS, unreachable: readonly string[] = []) {
  const sent: { path: string; at: number }[] = [];
  const diagnostics: OpenCodeDiagnostic[] = [];
  const fetch: typeof globalThis.fetch = (url, init) => {
    const path = new URL(String(url)).pathname;
    sent.push({ path, at: performance.now() });
    return unreachable.includes(path) ? Promise.reject(new TypeError('fetch failed')) : globalThis.fetch(url, init);
  };
  const harness = await createOpenCodeHarness({ events: [], ...scenario } as never, {
    options: { fetch, limits: { requestTimeoutMs, serverStartTimeoutMs: 10_000 }, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) } });
  return { harness, sent, reasons: () => diagnostics.map(({ reasonCode }) => reasonCode) };
}

const resuming = (harness: Awaited<ReturnType<typeof createOpenCodeHarness>>, signal?: AbortSignal) => {
  const { resumption } = harness.instance.adapter;
  if (resumption.kind !== 'supported') throw new Error('resumption unsupported');
  return Promise.resolve(resumption.resumeSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
    configuration: openCodeSelectedConfiguration(), binding: { conversationId: parseAgentProviderConversationId(OPENCODE_TEST_SESSION) },
    ...(signal ? { signal } : {}) }));
};

/** When the first of the provider's learning reads (its credential routes) was sent. */
const firstLearning = (sent: readonly { path: string; at: number }[]) => sent.find(({ path }) => path === '/api/integration' || path === '/api/config')!.at;

test('a resumed session\'s learning reads take one budget from the first of them: its subagents\' list, read once its event '
  + 'stream connects 1.5 s later, and the agent list held, it opens within the budget, and the ancestry it could not read warns, '
  + 'content-free', { timeout: 30_000 }, async () => {
  const { harness, sent, reasons } = await harnessed({ eventsDelayMs: 1_500, catalogReads: { '/api/agent': held }, sessionListReads: held,
    sessions: openCodeResumableSession() });
  try {
    const session = await resuming(harness);
    const ended = performance.now();
    assert.ok(ended - firstLearning(sent) < BUDGET_MS + 1_000, `the opening took ${Math.round(ended - firstLearning(sent))} ms from its first learning read`);
    assert.ok(reasons().includes('opencode_ancestry_read_late'), JSON.stringify(reasons()));
    await session.close({ reason: 'shutdown' });
  } finally {
    await harness.dispose();
  }
});

test('a catalog read OpenCode refuses ends at its refusal: an HTTP answer is no exit, so the opening waits for none and warns',
  { timeout: 30_000 }, async () => {
  const refused = [{ status: 503 }, { status: 503 }, { status: 503 }];
  const { harness, sent, reasons } = await harnessed({ catalogReads: { '/api/agent': refused } }, 5_000);
  try {
    const session = await harness.createSession();
    const ended = performance.now() - firstLearning(sent);
    // Waiting for an exit would hold the opening for the exit wait, 2 s, past its last refusal.
    assert.ok(ended < 1_900, `the opening took ${Math.round(ended)} ms from its first learning read`);
    assert.ok(reasons().includes('opencode_catalog_read_late'), JSON.stringify(reasons()));
    await session.close({ reason: 'shutdown' });
  } finally {
    await harness.dispose();
  }
});

test('disposing while an opening waits for the exit an unreachable read may mean ends that wait at once, leaving no timer', { timeout: 30_000 }, async () => {
  let afterDispose = Number.POSITIVE_INFINITY;
  const { started, live } = await timersDuring(async (sofar) => {
    const { harness } = await harnessed({}, 5_000, ['/api/agent']);
    const opening = harness.createSession().then(() => 'opened', () => 'ended');
    await until(() => startedIn(sofar, 'exitGrace.ts'), 'the wait for OpenCode\'s exit', 800);
    const disposing = performance.now();
    await harness.dispose();
    await opening;
    afterDispose = performance.now() - disposing;
  });
  assert.ok(startedIn(started, 'exitGrace.ts'), 'the opening waited for OpenCode\'s exit');
  assert.ok(afterDispose < 1_500, `the opening ended ${Math.round(afterDispose)} ms after disposal began`);
  assert.deepEqual(live.filter((frame) => frame.includes('exitGrace.ts')), []);
});

test('a learning read that fails at the transport ends within the budget, never waiting past it for an exit that does not come: '
  + 'the agent list unreachable and the model list held, the opening ends within the budget and warns', { timeout: 30_000 }, async () => {
  const { harness, sent, reasons } = await harnessed({ catalogReads: { '/api/model': held } }, 1_000, ['/api/agent']);
  try {
    await harness.createSession();
    const ended = performance.now();
    assert.ok(ended - firstLearning(sent) < 2_000, `the opening took ${Math.round(ended - firstLearning(sent))} ms from its first learning read`);
    assert.ok(reasons().includes('opencode_catalog_read_late'), JSON.stringify(reasons()));
  } finally {
    await harness.dispose();
  }
});

test('the reads a resume needs keep OpenCode\'s request timeout, and the budget starts with the learning reads: `/api/info` '
  + 'taking two-thirds of the timeout, the session\'s record and the agent list half of it, the session resumes with no catalog late',
{ timeout: 30_000 }, async () => {
  const { harness, reasons } = await harnessed({ infoDelayMs: 2_000, sessionRecordReads: [{ delayMs: 1_500 }],
    catalogReads: { '/api/agent': [{ delayMs: 1_500 }] }, sessions: openCodeResumableSession() });
  try {
    const session = await resuming(harness);
    assert.ok(!reasons().includes('opencode_catalog_read_late'), JSON.stringify(reasons()));
    await session.close({ reason: 'shutdown' });
  } finally {
    await harness.dispose();
  }
});

test('a resumed session\'s record keeps OpenCode\'s request timeout however long the learning reads took: the event stream '
  + 'connecting 2 s after them and the record taking 1.5 s more, the session resumes', { timeout: 30_000 }, async () => {
  const { harness } = await harnessed({ eventsDelayMs: 2_000, sessionRecordReads: [{ delayMs: 1_500 }], sessions: openCodeResumableSession() });
  try {
    const session = await resuming(harness);
    await session.close({ reason: 'shutdown' });
  } finally {
    await harness.dispose();
  }
});

test('OpenCode\'s own document, which nothing waits for, warns content-free when it fails or answers after the budget', { timeout: 30_000 }, async () => {
  for (const openapi of [false, 'held'] as const) {
    const { harness, reasons } = await harnessed({ openapi });
    try {
      await harness.createSession();
      await until(() => reasons().includes('opencode_openapi_read_late'), `the warning (${String(openapi)})`, 3 * BUDGET_MS);
    } finally {
      await harness.dispose();
    }
  }
});

test('two catalog reads while OpenCode holds its agent list: each ends at its own caller\'s abort, the other still waiting', { timeout: 30_000 }, async () => {
  const { harness, sent } = await harnessed({ catalogReads: { '/api/agent': [...held, ...held] } }, 10_000);
  try {
    const [first, second] = [new AbortController(), new AbortController()];
    const settled = (signal: AbortSignal) => {
      const read = Promise.resolve(harness.instance.configuration!.listConfiguration({ signal }));
      const state = { done: false };
      void read.then(() => { state.done = true; }, () => { state.done = true; });
      return state;
    };
    const [one, two] = [settled(first.signal), settled(second.signal)];
    await until(() => sent.filter(({ path }) => path === '/api/agent').length >= 2, 'both agent lists asked for');
    second.abort();
    await until(() => two.done, 'the second read ends at its own abort', 300);
    await delay(200);
    assert.equal(one.done, false, 'the first read still waits');
    first.abort();
    await until(() => one.done, 'the first read ends at its own abort', 300);
  } finally {
    await harness.dispose();
  }
});

test('a resumed session\'s opening aborted while OpenCode holds its subagents\' list rejects, and no session is returned', { timeout: 30_000 }, async () => {
  const { harness, sent } = await harnessed({ sessionListReads: held, sessions: openCodeResumableSession() }, 10_000);
  try {
    const abort = new AbortController();
    const opening = resuming(harness, abort.signal);
    void opening.catch(() => undefined);
    await until(() => sent.some(({ path }) => path === '/api/session'), 'the subagents\' list asked for');
    abort.abort();
    await assert.rejects(opening);
  } finally {
    await harness.dispose();
  }
});

test('an opening its caller aborts as OpenCode creates the session (the application\'s onBindingCreated aborting) rejects: '
  + 'nothing is committed after the abort', { timeout: 30_000 }, async () => {
  const { harness } = await harnessed({}, 10_000);
  try {
    const abort = new AbortController();
    const opening = Promise.resolve(harness.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
      configuration: openCodeSelectedConfiguration(), signal: abort.signal, onBindingCreated: () => abort.abort() }));
    await assert.rejects(opening);
  } finally {
    await harness.dispose();
  }
});
