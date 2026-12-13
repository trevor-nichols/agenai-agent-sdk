// ------------------------------------------------------------------------------------------------
//                tenthReview.test.ts - Credentials and additive ACP through the public Grok driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Transform } from 'node:stream';
import test from 'node:test';
import { parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID as sessionId, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done } from './support/grokBuildRequestTestSupport.js';

const secret = 'fixture-private-value';

for (const policy of ['default', 'identity', 'projected'] as const) {
  test(`Grok shields the credential behind a custom env name before the ${policy} policy and publication`, async (t) => {
    const diagnostics: ProviderDiagnostic[] = [];
    const visible: string[] = [];
    let promptId: string | number | undefined;
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
      // Cast keeps this regression runnable against the previous public declarations.
      ...{ credentialEnvKeys: ['MODEL_AUTH'] },
      env: { PATH: '/usr/bin:/bin', MODEL_AUTH: secret, GROK_LOG_FILE: `/fixture/${secret}/native.log` },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      ...(policy === 'default' ? {} : { displayPolicy: (text: string, context: { kind: string; field: string }) => {
        if (context.kind === 'display' && context.field === 'delta') visible.push(text);
        return policy === 'projected' && context.kind === 'display' ? `(${text})` : text;
      } }),
      processFactory(launch) {
        const child = harness.peer.processFactory(launch);
        return { ...child, stdout: child.stdout.pipe(new Transform({ transform(chunk, _encoding, callback) {
          const { id } = JSON.parse(String(chunk));
          callback(null, id === promptId && id !== undefined ? `${JSON.stringify({
            jsonrpc: '2.0', id, error: { code: -32603, message: `Native failure ${secret}` },
          })}\n` : chunk);
        } })) };
      },
    }, script: {
      async onPrompt(turn) {
        promptId = turn.prompt.id;
        turn.notify('session/future_status', { sessionId });
        for (let offset = 1; offset < secret.length; offset += 1) {
          for (const text of [secret.slice(0, offset), secret.slice(offset) + '\n']) {
            turn.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
          }
        }
        return done(turn);
      },
    } });
    t.after(harness.cleanup);
    const turn = await harness.startTurn(grokBuildTurnCommand());
    const outputs = await Array.fromAsync(turn.outputs);
    assert.ok(!JSON.stringify(outputs).includes(secret));
    assert.ok(!JSON.stringify(diagnostics).includes(secret));
    assert.ok(!visible.join('').includes(secret));
    assert.equal(harness.peer.launches[0]?.env.MODEL_AUTH, secret);
  });
}

test('the declared API credential stays out of the display callback across native chunks', async (t) => {
  const visible: string[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    credentials: { apiKey: secret },
    displayPolicy(value, input) { if (input.kind === 'display' && input.field === 'delta') visible.push(value); return value; },
  }, script: { async onPrompt(turn) {
    for (const text of [secret.slice(0, 8), secret.slice(8), ' ordinary tail']) {
      turn.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
    }
    return done(turn);
  } } });
  t.after(harness.cleanup);
  await Array.fromAsync((await harness.startTurn(grokBuildTurnCommand())).outputs);
  assert.equal(visible.join(''), '[REDACTED] ordinary tail');
});

test('Grok streams safe text immediately and flushes a nonmatching credential prefix on settlement', { timeout: 5_000 }, async (t) => {
  const nextChunk = Promise.withResolvers<void>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { credentials: { apiKey: secret } },
    script: { async onPrompt(turn) {
      const sendText = (text: string) => turn.notify('session/update', {
        sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      });
      sendText('safe text fixture');
      await nextChunk.promise;
      sendText(' detail fixture');
      return done(turn);
    } },
  });
  t.after(() => {
    nextChunk.resolve();
    return harness.cleanup();
  });
  const { outputs } = await harness.startTurn(grokBuildTurnCommand());
  const pieces: string[] = [];
  for await (const output of outputs) {
    if (output.kind !== 'event' || output.event.type !== 'content.delta') continue;
    pieces.push(output.event.payload.delta);
    if (pieces.length === 1) {
      assert.equal(pieces[0], 'safe text ');
      nextChunk.resolve();
    }
  }
  assert.equal(pieces.join(''), 'safe text fixture detail fixture');
});

test('Grok refuses a credential-bearing binding and omits a credential-bearing version', async (t) => {
  const credential = '98.97.96';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { version: credential, provider: { credentials: { apiKey: credential } },
    script: { initialize: (recorded) => ({ ...recorded, _meta: { agentVersion: credential } }), sessionNew: { sessionId: credential } },
  });
  t.after(harness.cleanup);
  const instance = await harness.instance;
  const readiness = await instance.checkReadiness();
  assert.ok(!JSON.stringify(readiness).includes(credential));
  const state = await instance.authenticationState?.read();
  assert.ok(!JSON.stringify(state).includes(credential));
  await assert.rejects(harness.createSession(), (error: unknown) =>
    error instanceof Error && error.name === 'GrokBuildPrivateCredentialError' && !error.message.includes(credential));
});

test('Grok preserves permissions with additive options and recovers from an unknown reverse method', async (t) => {
  const diagnostics: ProviderDiagnostic[] = [];
  const choices: unknown[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) },
    script: {
      sessionNew: { sessionId, configOptions: [{ type: 'future_selector', id: 'model', name: 'Future selector', currentValue: 'unknown' }] },
      async onPrompt(turn) {
        if (turn.promptId.endsWith('first-inbound')) {
          const { error } = await turn.request('session/future_callback', { sessionId });
          assert.ok(error !== null && typeof error === 'object' && !Array.isArray(error));
          choices.push(error.code);
          choices.push((await turn.request('session/request_permission', {
            sessionId, toolCall: { toolCallId: 'future-tool', kind: 'future_kind', title: 'run_terminal_command' },
            options: [{ optionId: 'future-choice', name: 'Future native choice', kind: 'future_choice' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }],
          })).result);
        }
        turn.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'later text' } } });
        return done(turn);
      },
    },
  });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  const toolKinds: string[] = [];
  for (const id of ['first-inbound', 'second-inbound']) {
    const turn = session.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId(id) });
    const events: AgentEvent[] = [];
    for await (const output of turn.outputs) {
      if (output.kind !== 'event') continue;
      events.push(output.event);
      if (output.event.type === 'item.started') toolKinds.push(output.event.payload.itemKind);
      if (output.event.type !== 'request.opened' || output.event.payload.request.requestKind !== 'approval') continue;
      const request = output.event.payload.request;
      assert.equal(request.subject.kind, 'tool');
      assert.deepEqual(request.options.map(({ optionId, label }) => [optionId, label]), [
        ['future-choice', 'Future native choice'], ['reject-once', 'Reject'],
      ]);
      assert.equal((await turn.resolveRequest({ resolution: { requestKind: 'approval', requestId: request.requestId,
        disposition: 'selected', optionId: request.options[0]!.optionId } })).status, 'delivered');
    }
    assert.deepEqual(events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []), ['later text']);
    const last = events.at(-1);
    assert.equal(last?.type === 'turn.completed' && last.payload.outcome, 'completed');
  }
  assert.ok(toolKinds.includes('dynamic_tool_call'));
  assert.deepEqual(choices, [-32601, { outcome: { outcome: 'selected', optionId: 'future-choice' } }]);
  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), [
    'grok_build_acp_additive_response_variant', 'grok_build_acp_unknown_reverse_method', 'grok_build_acp_additive_reverse_variant',
  ]);
  assert.equal(harness.peer.launches.length, 1);
});

test.skip('MS012 Workstream F considers a Grok tool snapshot that arrives after its terminal status');
