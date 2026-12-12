// ------------------------------------------------------------------------------------------------
//                ownerReceipts.test.ts - What was sent is settled by OpenCode's answer, read even while close runs; nothing is sent after (lifecycle census)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderSession, AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { LIMITS, RECORDED, SERVERS, SESSION_PATH, writes } from './support/lifecycleScene.js';
import { request, wireFates } from './support/wireFates.js';

const asked = (id: string, save: readonly string[] = []) => [
  { event: { type: 'permission.asked', data: { id, sessionID: OPENCODE_TEST_SESSION, action: 'read', resources: ['notes.txt'], save } } },
  { gate: `permission:${id}`, event: { type: 'permission.replied', data: { requestID: id, sessionID: OPENCODE_TEST_SESSION, reply: 'once' } } },
];
const PERMISSION = { ...RECORDED, events: [openCodeSyntheticTurn(asked('per_close'))] };
/** One whose `always` saves a project rule OpenCode keeps. */
const DURABLE = { ...RECORDED, events: [openCodeSyntheticTurn(asked('per_durable', ['notes.txt']))] };

/** Reads the turn in the background; `onRequest` is told each request it opens. */
function reading(execution: AgentProviderTurnExecution, onRequest: (requestId: string) => void) {
  return (async () => {
    for await (const output of execution.outputs) {
      if (output.kind === 'event' && output.event.type === 'request.opened') onRequest(output.event.payload.request.requestId);
    }
  })().catch(() => undefined);
}
const answer = (execution: AgentProviderTurnExecution, requestId: string, optionId: string, extra: Readonly<Record<string, unknown>> = {}) =>
  Promise.resolve(execution.resolveRequest({ resolution: { requestKind: 'approval', requestId: requestId as never, disposition: 'selected', optionId: optionId as never },
    ...extra }))
    .catch((error: { reasonCode?: string }) => ({ status: 'refused', code: error.reasonCode }));

for (const [kind, create] of SERVERS) {
  test(`a prompt OpenCode accepted, its answer overtaken by close, on a ${kind} server, is withdrawn once its answer arrives`, { timeout: 15_000 }, async () => {
    const fates = wireFates();
    const harness = await create({ ...RECORDED, events: [] } as never, { options: { limits: LIMITS, fetch: fates.fetch } });
    try {
      const session = await harness.resumeSession();
      fates.on(request('POST', '/prompt'), { kind: 'held' });
      const turn = reading(session.startTurn(openCodeTurn('Never delivered')), () => undefined);
      await fates.arrived;
      const closing = session.close({ reason: 'idle' });
      setTimeout(() => fates.release(), 100);
      await closing;
      await turn;
      assert.equal(writes(harness, /\/inbox\/[^/]+$/u).filter((entry) => entry.method === 'DELETE').length, 1);
    } finally {
      fates.release();
      await harness.dispose();
    }
  });

  test(`an answer OpenCode took, its receipt overtaken by close, on a ${kind} server, is delivered: close reads it before disposing`, { timeout: 15_000 }, async () => {
    const fates = wireFates();
    const harness = await create(PERMISSION as never, { options: { limits: LIMITS, fetch: fates.fetch } });
    try {
      const session = await harness.resumeSession();
      fates.on(request('POST', '/reply'), { kind: 'held' });
      const execution = session.startTurn(openCodeTurn('Work'));
      let answered: Promise<unknown> | undefined;
      const turn = reading(execution, (id) => { answered ??= answer(execution, id, 'once'); });
      await fates.arrived;
      const closing = session.close({ reason: 'idle' });
      setTimeout(() => fates.release(), 100);
      await closing;
      await turn;
      assert.deepEqual(await answered, { status: 'delivered' });
    } finally {
      fates.release();
      await harness.dispose();
    }
  });

  test(`an answer whose callback asked for close, queued behind close's failed refusal, on a ${kind} server, is never sent`, { timeout: 15_000 }, async () => {
    const fates = wireFates();
    const harness = await create(DURABLE as never, { options: { limits: LIMITS, fetch: fates.fetch } });
    try {
      const session: AgentProviderSession = await harness.resumeSession();
      fates.on(request('POST', '/reply', 'decision', 'reject'), { kind: 'status', status: 500, forward: false }, 3);
      const execution = session.startTurn(openCodeTurn('Work'));
      let answered: Promise<unknown> | undefined;
      let closing: unknown;
      const turn = reading(execution, (id) => {
        answered ??= answer(execution, id, 'always', { onProviderExecutionStarted() { closing = session.close({ reason: 'idle' }); } });
      });
      await turn;
      assert.ok(closing, 'the callback asked for close');
      // With its refusals failing, an attached OpenCode still lists the request, so close cannot confirm it settled.
      await Promise.resolve(closing).catch((error: Error) => assert.equal(error.name, 'OpenCodeTeardownError'));
      assert.equal(((await answered) as { status?: string }).status, 'refused');
      assert.deepEqual(writes(harness, /\/reply$/u).map((entry) => entry.body.decision).filter((decision) => decision === 'always'), []);
    } finally {
      await harness.dispose();
    }
  });
}

test('a switch never sent, its selection stopped before the write, leaves nothing of the provider\'s: a value another client sets stays theirs', { timeout: 15_000 }, async () => {
  const fates = wireFates();
  const stop = new AbortController();
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: { limits: LIMITS, fetch: fates.fetch } });
  try {
    const session = await harness.resumeSession();
    fates.on(({ method, path }) => method === 'GET' && path === SESSION_PATH, { kind: 'rewrite', edit: (answer) => { stop.abort(); return answer; } });
    const stopped = await (session as unknown as { configuration: { applyConfigurationSelection(input: unknown): Promise<unknown> } }).configuration
      .applyConfigurationSelection({ selection: { key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select',
        optionId: 'triage' } }, signal: stop.signal }).then(() => 'answered', () => 'stopped');
    assert.equal(stopped, 'stopped');
    const server = harness.server();
    const headers = { 'content-type': 'application/json', ...(server.password ? { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString('base64')}` } : {}) };
    assert.ok((await globalThis.fetch(new URL(`${SESSION_PATH}/agent`, server.url), { method: 'POST', headers, body: JSON.stringify({ agent: 'triage' }) })).ok);
    await session.close({ reason: 'idle' });
    assert.deepEqual(writes(harness, /\/agent$/u).map((entry) => entry.body.agent), ['triage'], 'only the other client\'s write');
  } finally {
    await harness.dispose();
  }
});
