// ------------------------------------------------------------------------------------------------
//                fourthTurnReview.test.ts - Native teardown, ordered publication, and forward tolerance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Transform } from 'node:stream';
import test from 'node:test';
import type { AgentEvent } from '@agen-ai/agent-protocol';
import { createGrokBuildAdapterHarness, GROK_BUILD_EDIT_OPTIONS, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done, select } from './support/grokBuildRequestTestSupport.js';
import type { GrokBuildPeerTurn } from '@agen-ai/provider-grok-build/testing';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

const sessionId = GROK_BUILD_TEST_THREAD_ID;
function message(turn: GrokBuildPeerTurn, text: string) {
  turn.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
}

for (const control of ['close', 'overlap', 'interrupt'] as const) {
  test(`Grok teardown dispatches one native cancel for ${control}`, { timeout: 8_000 }, async (t) => {
    const finish = Promise.withResolvers<void>();
    const cancelEntered = Promise.withResolvers<void>();
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { limits: { cancelGraceMs: 500 } }, script: { async onPrompt(turn) {
      message(turn, 'Active native turn');
      await finish.promise;
      return done(turn);
    }, onCancel: () => cancelEntered.resolve() } });
    t.after(async () => { finish.resolve(); await harness.cleanup(); });
    const session = await harness.openSession();
    const command = grokBuildTurnCommand();
    const execution = session.startTurn(command);
    const ready = Promise.withResolvers<void>();
    const drain = (async () => {
      for await (const output of execution.outputs) if (output.kind === 'event' && output.event.type === 'content.delta') ready.resolve();
    })();
    void drain.catch(() => undefined);
    await ready.promise;
    assert.equal(session.interruption.kind, 'supported');
    const interrupt = control === 'close' ? undefined : Promise.resolve(session.interruption.interruptTurn({ turnId: command.turnId, reason: 'user_requested' }));
    void interrupt?.catch(() => undefined);
    if (control === 'overlap') await cancelEntered.promise;
    if (control !== 'interrupt') await session.close({ reason: 'other' });
    if (interrupt) assert.deepEqual(await interrupt, { status: 'accepted' });
    assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'session/cancel').map(({ params }) => params), [
      { sessionId, _meta: { cancelTrigger: 'ctrl_c' } },
    ]);
    await assert.rejects(drain, { name: control === 'interrupt' ? 'ProviderTurnUncertaintyError' : 'AbortError' });
  });
}

test('Grok closes a published assistant item when the next event is refused', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { displayPolicy: (value, { kind }) => kind === 'identity' && value === 'command_execution' ? undefined : value },
    script: { async onPrompt(turn) {
      message(turn, 'First assistant item');
      turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'refused', title: 'Run', kind: 'execute' } });
      return done(turn);
    } },
  });
  t.after(harness.cleanup);
  const turn = await harness.startTurn(grokBuildTurnCommand());
  const items: unknown[] = [];
  await assert.rejects(async () => {
    for await (const output of turn.outputs) {
      if (output.kind === 'event' && (output.event.type === 'item.started' || output.event.type === 'item.completed')) {
        items.push([output.event.type, output.event.payload.itemKind, output.event.payload.status]);
      }
    }
  }, /refused/u);
  assert.deepEqual(items, [['item.started', 'assistant_message', 'in_progress'], ['item.completed', 'assistant_message', 'failed']]);
});

test('Grok holds later transcript events behind a command completion blocked by its approval', async (t) => {
  const toolCallId = 'ordered-command';
  const sent = Promise.withResolvers<void>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { async onPrompt(turn) {
    turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId, kind: 'execute', title: 'CLI' } });
    const answer = turn.request('session/request_permission', { sessionId, options: GROK_BUILD_EDIT_OPTIONS.map((option) => ({ ...option })), toolCall: { toolCallId } });
    turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'Native command output' } }] } });
    message(turn, 'Later assistant text');
    sent.resolve();
    await answer;
    return done(turn);
  } } });
  t.after(harness.cleanup);
  const execution = await harness.startTurn(grokBuildTurnCommand());
  const order: string[] = [];
  let answer: Promise<unknown> | undefined;
  for await (const output of execution.outputs) {
    if (output.kind !== 'event') continue;
    const { event } = output;
    if (event.type === 'request.opened') {
      await sent.promise;
      // Let both native updates enter before the answer releases the terminal event.
      answer = new Promise<void>((resolve) => setTimeout(resolve, 30)).then(() =>
        execution.resolveRequest({ resolution: select(event.payload.request, 'allow-once') }));
    }
    if (event.type === 'content.delta') order.push(event.payload.delta);
    if (event.type === 'item.completed' && event.payload.itemKind === 'command_execution') order.push('Command completed');
  }
  assert.deepEqual(await answer, { status: 'delivered' });
  assert.deepEqual(order, ['Native command output', 'Command completed', 'Later assistant text']);
});

test('Grok drains an already buffered stdout frame after observing process exit', async (t) => {
  const finish = Promise.withResolvers<void>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { processFactory(launch) {
      const child = harness.peer.processFactory(launch);
      const output = child.stdout.pipe(new Transform({ transform(chunk, _encoding, callback) {
        if (String(chunk).includes('Buffered tail')) setTimeout(() => callback(null, chunk), 30);
        else callback(null, chunk);
      } }));
      return { ...child, stdout: output };
    } }, script: { async onPrompt(turn) {
      message(turn, 'Buffered tail');
      harness.peer.exit(9);
      await finish.promise;
      return done(turn);
    } },
  });
  t.after(async () => { finish.resolve(); await harness.cleanup(); });
  const turn = await harness.startTurn(grokBuildTurnCommand());
  const deltas: string[] = [];
  await assert.rejects(async () => {
    for await (const output of turn.outputs) if (output.kind === 'event' && output.event.type === 'content.delta') deltas.push(output.event.payload.delta);
  }, { name: 'ProviderTurnUncertaintyError' });
  assert.deepEqual(deltas, ['Buffered tail']);
});

for (const method of ['_x.ai/session_notification', '_x.ai/session/update'] as const) {
  test(`Grok reports additive ${method} kinds and settles unfamiliar child terminal statuses`, async (t) => {
    const diagnostics: ProviderDiagnostic[] = [];
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { onDiagnostic: (event) => diagnostics.push(event) },
      script: { async onPrompt(turn) {
        turn.notify(method, { sessionId, update: { sessionUpdate: 'future_private_kind', text: 'private native marker' } });
        turn.notify(method, { sessionId, update: { sessionUpdate: 'subagent_spawned', child_session_id: 'child-review', description: 'Review' } });
        turn.notify(method, { sessionId, update: { sessionUpdate: 'subagent_finished', child_session_id: 'child-review', status: 'new_native_status' } });
        return done(turn);
      } },
    });
    t.after(harness.cleanup);
    const turn = await harness.startTurn(grokBuildTurnCommand());
    const events: AgentEvent[] = (await Array.fromAsync(turn.outputs)).flatMap((output) => output.kind === 'event' ? [output.event] : []);
    assert.deepEqual(events.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node.status] : []), ['running', 'failed']);
    assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), ['grok_build_acp_unknown_session_update', 'grok_build_acp_unknown_subagent_terminal_status']);
    assert.doesNotMatch(JSON.stringify(diagnostics), /private native marker|new_native_status|future_private_kind/u);
    assert.equal(events.at(-1)?.type, 'turn.completed');
  });
}
