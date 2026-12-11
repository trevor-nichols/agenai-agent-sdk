// ------------------------------------------------------------------------------------------------
//                requestQueueBound.test.ts - Native requests retain arrival order past the former waiting limit - Dependencies: codexHarness, protocolSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentApprovalOptionId, type AgentEvent } from '@agen-ai/agent-protocol';

import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import type { ProviderDiagnostic } from './support/processInstance.js';
import { readEventsUntil, settleWithin } from './support/providerExecutionReader.js';
import { completeNativeTurn, createProtocolSessionProcess, protocolTurn, startNativeTurn } from './support/protocolSession.js';

const THREAD = 'thread-request-queue';
const TURN = 'turn-request-queue';
const SENT = 67;
const PERMISSIONS = { network: { enabled: true } };

const nativeId = (index: number) => `queued-${index}`;
const permissionsRequest = (index: number) => ({
  id: nativeId(index), method: 'item/permissions/requestApproval',
  params: { threadId: THREAD, turnId: TURN, itemId: `tool-${index}`, cwd: '/workspace', startedAtMs: 1, permissions: PERMISSIONS },
});

/** Codex says something after its requests; the provider has read every request once the message completes. */
const ANSWER = { type: 'agentMessage', id: 'answer-after-requests', text: 'Waiting for approval.' };
const answer = (method: 'item/started' | 'item/completed') => ({ method, params: { threadId: THREAD, turnId: TURN, item: ANSWER } });

const waitingForRequest = (event: AgentEvent) => event.type === 'turn.state_changed' && event.payload.state === 'waiting_for_request';
const opened = (events: readonly AgentEvent[]) => events.flatMap((event) => event.type === 'request.opened'
  ? [{ native: event.providerRefs?.requestId, requestId: event.payload.request.requestId }]
  : []);

test("queued requests all reach the application in order beyond the former waiting limit", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'codex-request-queue-home-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const diagnostics: ProviderDiagnostic[] = [];
  const codex = createProtocolSessionProcess({
    threadId: THREAD,
    onTurnStart(process, id) {
      startNativeTurn(process, id, THREAD, TURN);
      for (let index = 1; index <= SENT; index += 1) process.push(permissionsRequest(index));
      process.push(answer('item/started'));
      process.push(answer('item/completed'));
    },
  });
  const harness = await createCodexTestInstance({
    processes: [codex],
    configuration: { env: { HOME: home } },
    options: { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } },
  });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const execution = session.startTurn(protocolTurn('codex-request-queue-turn'));
  const replies = () => codex.sentMessages.filter((message) => !('method' in message)).map((message) => JSON.stringify(message));

  let current = opened(await readEventsUntil(execution.outputs, waitingForRequest, 'the first request to open'));
  assert.deepEqual(current.map(({ native }) => native), [nativeId(1)]);
  const read = await readEventsUntil(execution.outputs, (event) => event.type === 'item.completed', 'every request to be read');
  assert.deepEqual(read.map((event) => event.type), ['item.started', 'content.delta', 'item.completed']);
  assert.deepEqual(replies(), []);
  assert.deepEqual(diagnostics, []);

  for (let index = 1; index <= SENT; index += 1) {
    const requestId = current[0]!.requestId;
    assert.deepEqual(await settleWithin(execution.resolveRequest({ resolution: {
      requestKind: 'approval', requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId('turn'),
    } }), `the answer to request ${index}`), { status: 'delivered' });
    codex.push({ method: 'serverRequest/resolved', params: { threadId: THREAD, requestId: nativeId(index) } });
    if (index === SENT) break;
    current = opened(await readEventsUntil(execution.outputs, waitingForRequest, `request ${index + 1} to open`));
    assert.deepEqual(current.map(({ native }) => native), [nativeId(index + 1)]);
  }
  completeNativeTurn(codex, THREAD, TURN);
  await readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the turn to complete');
  assert.deepEqual(replies(), Array.from({ length: SENT }, (_, index) =>
    JSON.stringify({ id: nativeId(index + 1), result: { permissions: PERMISSIONS, scope: 'turn' } })));
  assert.deepEqual(diagnostics, []);
});
