// ------------------------------------------------------------------------------------------------
//                nativeSurface.test.ts - Grok's steering and workspace trust through the runtime
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentCleanupOutcome } from '@agen-ai/agent-runtime';
import type { GrokBuildJson } from '@agen-ai/provider-grok-build/testing';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID as sessionId, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';

const steeringAcknowledgements: Readonly<Record<string, GrokBuildJson>> = {
  'wrapped result with additive fields': { result: { status: 'queued', queue: { entry: 1 } }, future: true },
  'flat result with an additive result member': { status: 'queued', result: { queue: { entry: 1 } } },
  'flat queued acknowledgement with a wrapped pending status': { status: 'queued', result: { status: 'pending' } },
  'wrapped queued acknowledgement with a flat pending status': { status: 'pending', result: { status: 'queued' } },
};
for (const [shape, acknowledgement] of Object.entries(steeringAcknowledgements)) {
test(`Grok steering preserves a ${shape} and keeps the session usable`, async (t) => {
  const hold = Promise.withResolvers<void>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    onRequest(frame) {
      if (frame.method !== '_x.ai/interject') return;
      assert.deepEqual(frame.params, { sessionId, text: 'Continue with these details.', content: [{ type: 'text', text: 'Continue with these details.' }] });
      hold.resolve();
      return acknowledgement;
    },
    async onPrompt(turn) {
      if (turn.promptId === 'different') return { stopReason: 'end_turn' };
      turn.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Still running.' } } });
      await hold.promise;
      return { stopReason: 'end_turn' };
    },
  } });
  t.after(() => { hold.resolve(); return harness.cleanup(); });
  const session = await harness.createSession();
  const steeringPort = session.steering;
  assert.equal(steeringPort.kind, 'supported');
  const turn = grokBuildTurnCommand();
  const steering = { ...turn, parts: [{ type: 'text', text: 'Continue with these details.' }] } as const;
  let observed = false;
  for await (const output of session.startTurn(turn).outputs) {
    if (output.kind !== 'event' || output.event.type !== 'content.delta') continue;
    observed = true;
    await assert.rejects(async () => steeringPort.steerTurn({ ...steering, turnId: parseAgentTurnId('wrong-turn') }), { code: 'active_turn_mismatch' });
    assert.deepEqual(await steeringPort.steerTurn(steering), { status: 'delivered' });
  }
  assert.ok(observed);
  await assert.rejects(async () => steeringPort.steerTurn(steering), { code: 'active_turn_mismatch' });
  const followup = await Array.fromAsync(session.startTurn({ ...turn, turnId: parseAgentTurnId('steering-followup') }).outputs);
  assert.ok(followup.some((entry) => entry.kind === 'event' && entry.event.type === 'turn.completed'
    && entry.event.payload.outcome === 'completed'));
  assert.equal(harness.peer.received.filter(({ method }) => method === '_x.ai/interject').length, 1);
});
}

for (const selection of ['trust', 'reject', 'close'] as const) {
  test(`Grok folder trust advertises the native client capability and preserves ${selection}`, async (t) => {
    let response: import('@agen-ai/provider-grok-build/testing').GrokBuildPeerMessage | undefined;
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
      async onPrompt(turn) {
        response = await turn.request('_x.ai/folder_trust/request', {
          sessionId, cwd: '/fixture/project', workspace: '/fixture/project', configKinds: ['plugins', 'future_config'],
        });
        return { stopReason: 'end_turn' };
      },
    } });
    t.after(harness.cleanup);
    const session = await harness.createSession();
    const initialize = harness.peer.received.find(({ method }) => method === 'initialize');
    assert.deepEqual((initialize?.params as { clientCapabilities?: unknown }).clientCapabilities, {
      _meta: { 'x.ai/folderTrust': { interactive: true } },
    });
    const execution = session.startTurn(grokBuildTurnCommand());
    let opened = false;
    let close: Promise<AgentCleanupOutcome | void> | undefined;
    try { for await (const output of execution.outputs) {
      if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
      const { request } = output.event.payload;
      assert.equal(request.requestKind, 'approval');
      assert.deepEqual(request.options.map(({ optionId }) => optionId), ['trust', 'reject']);
      assert.equal(output.event.providerRefs?.conversationId, sessionId);
      assert.match(request.prompt, /\/fixture\/project.*plugins, future_config/su);
      opened = true;
      if (selection === 'close') { close = Promise.resolve(session.close({ reason: 'shutdown' })); continue; }
      const choice = request.options.find(({ optionId }) => optionId === selection)!;
      assert.equal((await execution.resolveRequest({ resolution: {
        requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: choice.optionId,
      } })).status, 'delivered');
    } } catch (error) {
      assert.equal(selection, 'close');
      assert.equal((error as Error).name, 'AbortError');
    }
    await close;
    assert.ok(opened);
    if (selection === 'close') assert.deepEqual(response?.error, { code: -32800, message: 'Request cancelled' });
    else assert.deepEqual(response?.result, { outcome: selection });
  });
}

for (const transformPath of [false, true, 'controls'] as const) {
test(`Grok opens a folder trust question before binding (transform path: ${transformPath})`, { timeout: 5_000 }, async (t) => {
  let requested = false;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    ...(transformPath ? { displayPolicy: (value, input) => input.kind === 'display' && input.field === 'path'
      ? (transformPath === 'controls' ? '\tworkspace\nconfiguration\r details' : 'workspace') : value } : {}),
  }, script: {
    async onRequest(message, _notify, reverse) {
      if (message.method !== 'session/new') return;
      const workspace = (message.params as { cwd: string }).cwd;
      const answer = await reverse('_x.ai/folder_trust/request', {
        sessionId, cwd: workspace, workspace, configKinds: ['hooks'],
      });
      assert.deepEqual(answer.result, { outcome: 'trust' });
      return { sessionId };
    },
  } });
  t.after(harness.cleanup);
  const { grokBuildSessionContext } = await import('./support/grokBuildAdapterTestHarness.js');
  const { adapter } = await harness.instance;
  const session = await adapter.createSession({
    ...grokBuildSessionContext(undefined, harness.workspaceRoot),
    onBindingCreated() { assert.ok(requested); },
    interactions: { async onRequest(interaction) {
      assert.equal(interaction.request.kind, 'decision');
      const request = interaction.request;
      assert.equal(request.target.path, harness.workspaceRoot);
      if (transformPath) assert.match(request.description ?? '', /^Workspace: workspace\b/u);
      if (transformPath === 'controls') assert.ok(request.description?.includes('workspace\nconfiguration details'));
      assert.deepEqual(request.choices.map(({ choiceId }) => choiceId), ['trust', 'reject']);
      requested = true;
      assert.equal((await interaction.respond({ kind: 'decision', choiceId: request.choices[0].choiceId })).status, 'delivered');
      assert.equal((await interaction.terminal).kind, 'answered');
    } },
  });
  assert.ok(requested);
  assert.equal(session.binding.conversationId, sessionId);
  await session.close({ reason: 'idle' });
});
}

for (const outcome of ['closed', 'notResident', 'superseded', 'unfamiliar', 'standard acknowledgement']) {
  test(`advertised native close precedes teardown and honors ${outcome}`, { timeout: 5_000 }, async (t) => {
    const { grokBuildSessionContext } = await import('./support/grokBuildAdapterTestHarness.js');
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
      initialize: (recorded) => ({ ...recorded, agentCapabilities: {
        loadSession: true, sessionCapabilities: { close: {} },
      } }),
      onRequest(message): GrokBuildJson | undefined {
        if (message.method !== 'session/close') return;
        assert.deepEqual(message.params, { sessionId });
        assert.equal(harness.peer.terminations.length, 0);
        return outcome === 'standard acknowledgement' ? {} : { _meta: { 'x.ai/closeOutcome': outcome } };
      },
    } });
    const unconfirmed = outcome === 'superseded' || outcome === 'unfamiliar';
    const unavailable = { reasonCode: 'grok_build_session_close_unconfirmed' };
    t.after(unconfirmed ? () => assert.rejects(harness.cleanup, unavailable) : harness.cleanup);
    const { adapter } = await harness.instance;
    const session = await harness.createSession();
    if (unconfirmed) {
      await assert.rejects(async () => session.close({ reason: 'idle' }), unavailable);
      await assert.rejects(async () => session.close({ reason: 'shutdown' }), unavailable);
    } else {
      await session.close({ reason: 'idle' });
      await session.close({ reason: 'shutdown' });
    }
    assert.equal(harness.peer.terminations.length, 1);
    assert.equal(harness.peer.received.filter(({ method }) => method === 'session/close').length, 1);
    if (unconfirmed) return;
    assert.equal(adapter.resumption.kind, 'supported');
    const resumed = await adapter.resumption.resumeSession({
      ...grokBuildSessionContext(undefined, harness.workspaceRoot), binding: session.binding,
    });
    t.after(() => resumed.close({ reason: 'idle' }));
    assert.deepEqual(resumed.binding, session.binding);
    assert.equal(harness.peer.received.filter(({ method }) => method === 'session/load').length, 1);
  });
}
