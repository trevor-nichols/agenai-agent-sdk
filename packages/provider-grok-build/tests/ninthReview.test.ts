// ------------------------------------------------------------------------------------------------
//                ninthReview.test.ts - Credential publication, nested updates and tool snapshots
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Transform } from 'node:stream';
import test from 'node:test';
import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID as sessionId, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done } from './support/grokBuildRequestTestSupport.js';

for (const identity of [false, true]) test(`Grok never publishes supplied credentials with identity policy ${identity}`, async (t) => {
  const apiKey = 'fixture-key-should-stay-private';
  const secret = 'fixture-environment-secret-without-token-shape';
  const diagnostics: ProviderDiagnostic[] = [];
  let promptId: string | number | undefined;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    credentials: { apiKey },
    credentialEnvKeys: ['EXAMPLE_CLIENT_SECRET'],
    env: { PATH: '/usr/bin:/bin', EXAMPLE_CLIENT_SECRET: secret, GROK_LOG_FILE: `/fixture/${secret}/native.log` },
    onDiagnostic: (value) => diagnostics.push(value),
    ...(identity ? { displayPolicy: (value: string) => value } : {}),
    processFactory(launch) {
      const child = harness.peer.processFactory(launch);
      return { ...child, stdout: child.stdout.pipe(new Transform({ transform(chunk, _encoding, callback) {
        const { id } = JSON.parse(String(chunk));
        callback(null, id === promptId && id !== undefined ? `${JSON.stringify({
          jsonrpc: '2.0', id, error: { code: -32603, message: `Fixture rejected ${apiKey} and ${secret}` },
        })}\n` : chunk);
      } })) };
    },
  }, script: { async onPrompt(turn) {
    promptId = turn.prompt.id;
    turn.notify('session/future_status', { sessionId });
    for (const text of ['Starts ', secret.slice(0, 14), secret.slice(14), ' ends']) {
      turn.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
    }
    return done(turn);
  } } });
  t.after(harness.cleanup);
  const turn = await harness.startTurn(grokBuildTurnCommand());
  const outputs = await Array.fromAsync(turn.outputs);
  const published = JSON.stringify(outputs);
  assert.match(published, /Fixture rejected/u);
  assert.ok(!published.includes(apiKey) && !published.includes(secret), 'a supplied credential appeared in public events');
  assert.equal(outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'content.delta'
    ? [output.event.payload.delta] : []).join(''), 'Starts [REDACTED] ends');
  assert.equal(diagnostics.length, 1);
  assert.ok(diagnostics[0]!.harnessLogs?.some((path) => path.endsWith('/native.log')));
  assert.ok(!JSON.stringify(diagnostics).includes(secret), 'a supplied credential appeared in diagnostics');
  assert.equal(harness.peer.launches[0]?.env.XAI_API_KEY, apiKey);
  assert.equal(harness.peer.launches[0]?.env.EXAMPLE_CLIENT_SECRET, secret);
});

test('unknown nested tool and content variants keep the Grok connection and later text', async (t) => {
  const diagnostics: ProviderDiagnostic[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { onDiagnostic: (value) => diagnostics.push(value) },
    script: { async onPrompt(turn) {
      const notify = (update: Parameters<typeof turn.notify>[1]) => turn.notify('session/update', { sessionId, update });
      notify({ sessionUpdate: 'tool_call', toolCallId: 'future-call', kind: 'future_kind', title: 'run_terminal_command', status: 'completed' });
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'future_block', privateDescription: 'hidden extension payload' } });
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'known text' } });
      return done(turn);
    } },
  });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  for (const id of ['first-nested-turn', 'second-nested-turn']) {
    const outputs = await Array.fromAsync(session.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId(id) }).outputs);
    const events = outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
    assert.deepEqual(events.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind !== 'assistant_message'
      ? [event.payload.itemKind] : []), ['dynamic_tool_call']);
    assert.deepEqual(events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []), ['known text']);
    const last = events.at(-1);
    assert.equal(last?.type === 'turn.completed' && last.payload.outcome, 'completed');
  }
  assert.equal(harness.peer.launches.length, 1);
  assert.equal(diagnostics.filter(({ reasonCode }) => reasonCode === 'grok_build_acp_additive_update_variant').length, 4);
  assert.doesNotMatch(JSON.stringify(diagnostics), /future_kind|future_block|hidden extension payload/u);
});

test('Grok extends and replaces command output before publishing the append-only transcript', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { async onPrompt(turn) {
    for (const [toolCallId, snapshots] of [
      ['extended', ['first', 'first plus', 'first plus end']],
      ['replaced', ['obsolete', 'replacement', 'replacement']],
    ] as const) for (const [index, text] of snapshots.entries()) {
      turn.notify('session/update', { sessionId, update: {
        sessionUpdate: index === 0 ? 'tool_call' : 'tool_call_update', toolCallId, title: 'Command',
        kind: 'execute', status: index === 2 ? 'completed' : 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text } }],
      } });
    }
    return done(turn);
  } } });
  t.after(harness.cleanup);
  const turn = await harness.startTurn(grokBuildTurnCommand());
  const published = new Map<string, string>();
  for await (const output of turn.outputs) {
    if (output.kind !== 'event' || output.event.type !== 'content.delta' || output.event.payload.streamKind !== 'command_output') continue;
    const { itemId, delta } = output.event.payload;
    published.set(itemId, (published.get(itemId) ?? '') + delta);
  }
  assert.deepEqual([...published.values()], ['first plus end', 'replacement']);
});
