// ------------------------------------------------------------------------------------------------
//                closeAnswers.test.ts - What close may write is decided by OpenCode's answers and reports (review 26 A, item 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentCleanupOutcome } from '@agen-ai/agent-runtime';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { collectOpenCodeTurn, openCodeSelectedConfiguration, openCodeTurn } from './support/harness.js';
import { LIMITS, RECORDED, selection, SESSION_PATH, writes } from './support/lifecycleScene.js';

const model = (id: string) => ({ providerID: 'openai', id, variant: 'default' });
const nativeFetch = globalThis.fetch;

test('a plan switch OpenCode refuses, its answer arriving after close began, is not the provider\'s: the agent another client then chose stays', { timeout: 10_000 }, async () => {
  const received = Promise.withResolvers<{ url: string; init: RequestInit; status: number }>();
  const [releaseReply, otherClientDone] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let [armed, closeStarted, readBeforeReply, replyReleased] = [true, false, false, false];
  const harness = await createOpenCodeAttachHarness({ ...RECORDED, rejectedAgentWrites: [0] } as never, { options: { limits: LIMITS,
    async fetch(url, init) {
      const path = new URL(String(url)).pathname;
      if (armed && path === `${SESSION_PATH}/agent` && init?.method === 'POST') {
        armed = false;
        const response = await nativeFetch(url, init);
        received.resolve({ url: String(url), init: init!, status: response.status });
        await releaseReply.promise;
        return response;
      }
      if (closeStarted && path === SESSION_PATH && init?.method === 'GET') {
        readBeforeReply ||= !replyReleased;
        await otherClientDone.promise;
      }
      return nativeFetch(url, init);
    } } });
  let closing: Promise<AgentCleanupOutcome | void> | undefined;
  let turn: Promise<unknown> | undefined;
  try {
    const session = await harness.resumeSession();
    turn = collectOpenCodeTurn(session, openCodeTurn('Plan', 'held-plan', 'plan')).catch(() => undefined);
    const refused = await received.promise;
    assert.equal(refused.status, 400);
    closeStarted = true;
    closing = Promise.resolve(session.close({ reason: 'idle' }));
    const concurrent = await nativeFetch(refused.url, { method: 'POST', headers: refused.init.headers, body: JSON.stringify({ agent: 'plan' }) });
    assert.equal(concurrent.status, 204);
    otherClientDone.resolve();
    await delay(150);
    replyReleased = true;
    releaseReply.resolve();
    await Promise.all([closing, turn]);
    assert.deepEqual({ readBeforeReply, agents: writes(harness, /\/agent$/u).map((entry) => entry.body.agent), prompts: writes(harness, /\/prompt$/u).length },
      { readBeforeReply: false, agents: ['plan', 'plan'], prompts: 0 });
  } finally {
    otherClientDone.resolve();
    releaseReply.resolve();
    await Promise.allSettled([turn, closing]);
    await harness.dispose();
  }
});

test('a restore whose ownership read fails is not written: the model another client chose while close put the agent back stays', { timeout: 10_000 }, async () => {
  const diagnostics: string[] = [];
  let [afterAgentRestore, failedRead] = [false, false];
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: { limits: LIMITS, onDiagnostic: (item) => diagnostics.push(item.reasonCode),
    async fetch(url, init) {
      const endpoint = new URL(String(url));
      if (init?.method === 'POST' && endpoint.pathname === `${SESSION_PATH}/agent` && JSON.parse(String(init.body)).agent === 'build') {
        const restored = await nativeFetch(url, init);
        endpoint.pathname = `${SESSION_PATH}/model`;
        const changed = await nativeFetch(endpoint, { method: 'POST', headers: init.headers, body: JSON.stringify({ model: model('gpt-6.1-nova') }) });
        assert.equal(changed.status, 204);
        afterAgentRestore = true;
        return restored;
      }
      if (afterAgentRestore && !failedRead && init?.method === 'GET' && endpoint.pathname === SESSION_PATH) {
        failedRead = true;
        return new Response(null, { status: 503 });
      }
      return nativeFetch(url, init);
    } } });
  try {
    const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'model', optionId: 'openai/gpt-6.1-terra' }]));
    assert.ok((await collectOpenCodeTurn(session, openCodeTurn('Use a model'))).events.some((event) => event.type === 'turn.completed'));
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    await session.close({ reason: 'idle' });
    assert.equal(failedRead, true);
    assert.deepEqual(writes(harness, /\/model$/u).map((entry) => entry.body.model.id), ['gpt-6.1-terra', 'gpt-6.1-nova']);
    assert.ok(diagnostics.includes('opencode_settings_not_restored'), 'the model close could not confirm is reported');
  } finally {
    await harness.dispose();
  }
});
