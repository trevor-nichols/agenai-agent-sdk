// ------------------------------------------------------------------------------------------------
//                turnExitReview.test.ts - Native turn exits, approval subjects and setting ownership
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { parseAgentInstanceId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';
import {
  createGrokBuildAdapterHarness, GROK_BUILD_EDIT_OPTIONS, GROK_BUILD_TEST_THREAD_ID, grokBuildSessionContext, grokBuildTurnCommand,
} from './support/grokBuildAdapterTestHarness.js';
import { done, select } from './support/grokBuildRequestTestSupport.js';

const sessionId = GROK_BUILD_TEST_THREAD_ID;

async function openProviderSessionForClose(t: TestContext, harness: ReturnType<typeof createGrokBuildAdapterHarness>) {
  const driver = createGrokBuildProviderDriver({
    binaryPath: harness.binaryPath, processFactory: harness.peer.processFactory, limits: { cancelGraceMs: 50 },
    catalogWorkingDirectory: harness.workspaceRoot, env: { HOME: harness.workspaceRoot, PATH: '/usr/bin:/bin' },
  });
  const instance = await driver.materialize({
    instanceId: parseAgentInstanceId('close-review'), providerKey: driver.providerKey, driverConfiguration: {},
  });
  t.after(() => instance.dispose?.());
  const session = await instance.adapter.createSession({ ...grokBuildSessionContext(undefined, harness.workspaceRoot), onBindingCreated() {} });
  t.after(() => session.close({ reason: 'other' }));
  return session;
}

for (const exit of ['crash', 'malformed ACP', 'interrupt', 'session close'] as const) {
  test(`native Grok ${exit} closes all three published items before the turn exits`, { timeout: 10_000 }, async (t) => {
    const finish = Promise.withResolvers<void>();
    const breakTransport = Promise.withResolvers<void>();
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
      onCancel() { if (exit === 'interrupt') finish.resolve(); },
      async onPrompt(turn) {
      for (const [sessionUpdate, text] of [['agent_message_chunk', 'Hello'], ['agent_thought_chunk', 'Thinking']] as const) {
        turn.notify('session/update', { sessionId, update: { sessionUpdate, content: { type: 'text', text } } });
      }
      turn.notify('session/update', { sessionId, update: {
        sessionUpdate: 'tool_call', toolCallId: 'running-tool', status: 'in_progress', title: 'Run a command', kind: 'execute',
      } });
      await Promise.race([finish.promise, breakTransport.promise.then(() => {
        turn.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: null } });
      })]);
      return exit === 'interrupt' ? { ...done(turn), stopReason: 'cancelled' } : done(turn);
    } } });
    t.after(async () => { finish.resolve(); await harness.cleanup(); });
    const started: string[] = [];
    const completed: unknown[] = [];
    const command = grokBuildTurnCommand();
    // The runtime's outer close revokes its reader immediately. Exercise closure with a live SPI reader.
    const session = exit === 'session close' ? await openProviderSessionForClose(t, harness) : await harness.openSession();
    const execution = session.startTurn(command);
    let settling: Promise<unknown> | undefined;
    const drain = async () => {
      for await (const output of execution.outputs) {
        if (output.kind !== 'event') continue;
        const { event } = output;
        if (event.type === 'item.started') {
          started.push(event.payload.itemKind);
          if (started.length === 3) {
            switch (exit) {
              case 'crash': harness.peer.exit(1); break;
              case 'malformed ACP': breakTransport.resolve(); break;
              case 'interrupt': settling = harness.interruptTurn({ turnId: command.turnId, reason: 'user_requested' }); break;
              case 'session close': settling = Promise.resolve(session.close({ reason: 'other' })); break;
            }
            void settling?.catch(() => undefined);
          }
        }
        if (event.type === 'item.completed') completed.push([event.payload.itemKind, event.payload.status]);
      }
    };
    if (exit === 'interrupt') await drain();
    else await assert.rejects(drain, { name: 'ProviderTurnUncertaintyError' });
    await settling;
    assert.deepEqual(started, ['assistant_message', 'reasoning', 'command_execution']);
    assert.deepEqual(completed, started.map((kind) => [kind, exit === 'interrupt' ? 'canceled' : 'failed']));
  });
}

test('repeated native approvals of one subagent tool have live distinct subjects', async (t) => {
  const child = 'known-repeat-child';
  const toolCallId = 'same-native-tool';
  const answers: unknown[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { async onPrompt(turn) {
    turn.notify('_x.ai/session_notification', { sessionId, update: {
      sessionUpdate: 'subagent_spawned', child_session_id: child, parent_session_id: sessionId, description: 'Review',
    } });
    for (const title of ['First permission', 'Second permission']) {
      turn.notify('_x.ai/session_notification', { sessionId: child, update: {
        sessionUpdate: 'pending_interaction', tool_call_id: toolCallId, kind: 'permission',
      } });
      answers.push((await turn.request('session/request_permission', {
        sessionId, options: GROK_BUILD_EDIT_OPTIONS.map((option) => ({ ...option })),
        toolCall: { toolCallId, title, kind: 'edit', _meta: { 'x.ai/requestingSessionId': child } },
      }, { acknowledge: false })).result);
    }
    return done(turn);
  } } });
  t.after(harness.cleanup);
  const live = new Set<string>();
  const subjects: string[] = [];
  let terminal: string | undefined;
  const execution = await harness.startTurn(grokBuildTurnCommand());
  for await (const output of execution.outputs) {
    if (output.kind !== 'event') continue;
    const { event } = output;
    if (event.type === 'item.started') live.add(event.payload.itemId);
    if (event.type === 'item.completed') live.delete(event.payload.itemId);
    if (event.type === 'turn.completed') terminal = event.payload.outcome;
    if (event.type !== 'request.opened') continue;
    const { request } = event.payload;
    assert.equal(request.requestKind, 'approval');
    assert.ok('itemId' in request.subject);
    assert.equal(live.has(request.subject.itemId), true);
    assert.equal(event.providerRefs?.itemId, toolCallId);
    subjects.push(request.subject.itemId);
    assert.deepEqual(await execution.resolveRequest({ resolution: select(request, 'allow-once') }), { status: 'delivered' });
  }
  assert.equal(new Set(subjects).size, 2);
  assert.deepEqual(answers, Array.from({ length: 2 }, () => ({ outcome: { outcome: 'selected', optionId: 'allow-once' } })));
  assert.deepEqual([terminal, live.size], ['completed', 0]);
});

for (const before of ['plan', 'custom'] as const) {
  test(`Grok leaves the original ${before} mode after a plan turn`, async (t) => {
    let mode: string = before;
    const observed: string[] = [];
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
      onRequest(message, notify) {
        if (message.method === 'session/new') notify('session/update', {
          sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: mode },
        });
        if (message.method === 'session/set_mode') mode = (message.params as { modeId: string }).modeId;
        return undefined;
      },
      async onPrompt(turn) { observed.push(mode); return done(turn); },
    } });
    t.after(harness.cleanup);
    const session = await harness.createSession();
    const command = grokBuildTurnCommand();
    for (const interactionMode of ['plan', 'default'] as const) {
      const outputs = await Array.fromAsync(session.startTurn({
        ...command, turnId: parseAgentTurnId('mode-' + interactionMode), interactionMode,
      }).outputs);
      const last = outputs.at(-1);
      assert.equal(last?.kind === 'event' && last.event.type === 'turn.completed' && last.event.payload.outcome, 'completed');
    }
    assert.deepEqual(observed, ['plan', before]);
    assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'session/set_mode').map(({ params }) => params),
      before === 'plan' ? [] : [{ sessionId, modeId: 'plan' }, { sessionId, modeId: before }]);
  });
}

function isNativeTitle(event: AgentEvent): event is Extract<AgentEvent, { type: 'item.started' }> {
  return event.type === 'item.started' && event.payload.itemKind === 'command_execution';
}

for (const policy of [false, true]) {
  test(`Grok bounds and publishes raw turn text with display policy ${policy}`, async (t) => {
    const long = '界'.repeat(6_000);
    const displayCalls: string[] = [];
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      ...(policy ? { provider: { displayPolicy(value, { kind }) {
        if (kind !== 'display') return value;
        if (['Raw abc', 'Mapped abc', 'Raw answer', 'Raw thought', 'Raw output'].includes(value)) displayCalls.push(value);
        return ({ 'Raw abc': 'Mapped abc', 'Mapped abc': 'Twice abc', 'Raw answer': 'Mapped answer', 'Raw thought': 'Mapped thought',
          'Raw output': 'Mapped output' } as Record<string, string>)[value] ?? value;
      } } } : {}),
      script: { async onPrompt(turn) {
        turn.notify('session/update', { sessionId, update: {
          sessionUpdate: 'tool_call', toolCallId: 'text-tool', title: 'Raw abc', kind: 'execute',
          _meta: { 'x.ai/tool': { name: 'run_terminal_command' } },
          content: [{ type: 'content', content: { type: 'text', text: 'Raw output' } }],
        } });
        turn.notify('session/update', { sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: policy ? 'Raw answer' : long },
        } });
        if (policy) turn.notify('session/update', { sessionId, update: {
          sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Raw thought' },
        } });
        return done(turn);
      } },
    });
    t.after(harness.cleanup);
    const execution = await harness.startTurn(grokBuildTurnCommand());
    const events = (await Array.fromAsync(execution.outputs)).flatMap((output) => output.kind === 'event' ? [output.event] : []);
    assert.deepEqual(events.filter(isNativeTitle).map(({ payload }) => payload.title), [policy ? 'Mapped abc' : 'Raw abc']);
    assert.deepEqual(events.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output'
      ? [event.payload.delta] : []), [policy ? 'Mapped output' : 'Raw output']);
    const deltas = events.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind !== 'command_output' ? [event.payload.delta] : []);
    assert.equal(deltas.length, 2);
    assert.equal(deltas.join(''), policy ? 'Mapped answerMapped thought' : long);
    assert.deepEqual(displayCalls, policy ? ['Raw abc', 'Raw output', 'Raw answer', 'Raw thought'] : []);
  });
}

test('Grok preserves ACP v1 turns with additive notification kinds', async (t) => {
  const diagnostics: ProviderDiagnostic[] = [];
  const raw = 'additive-private-fixture-payload';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    version: '1.0.99', provider: { onDiagnostic: (event) => diagnostics.push(event) },
    script: { async onPrompt(turn) {
      turn.notify('_x.ai/future_notification', { raw });
      turn.notify('session/update', { sessionId, update: { sessionUpdate: 'future_notification', raw } });
      turn.notify('session/update', { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Known update' },
      } });
      return done(turn);
    } },
  });
  t.after(harness.cleanup);
  const turn = await harness.startTurn(grokBuildTurnCommand());
  const events = (await Array.fromAsync(turn.outputs)).flatMap((output) => output.kind === 'event' ? [output.event] : []);
  assert.deepEqual(events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []), ['Known update']);
  assert.equal(events.at(-1)?.type, 'turn.completed');
  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), ['grok_build_acp_unknown_extension_notification', 'grok_build_acp_unknown_session_update']);
  assert.equal(JSON.stringify(diagnostics).includes(raw), false);
});
