// ------------------------------------------------------------------------------------------------
//                eighthOutputReview.test.ts - Grok stop reasons and partial native tool reports
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID as sessionId, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done } from './support/grokBuildRequestTestSupport.js';

test('an unfamiliar Grok prompt stop reason ends as failed and leaves the ACP session usable', async (t) => {
  const diagnostics: ProviderDiagnostic[] = [];
  let prompts = 0;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { onDiagnostic: (event) => diagnostics.push(event) },
    script: { async onPrompt(turn) { return ++prompts === 1 ? { stopReason: 'unrecognized_native_reason' } : done(turn); } },
  });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  const first = (await Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs)).at(-1);
  assert.equal(first?.kind === 'event' && first.event.type === 'turn.completed' && first.event.payload.outcome, 'failed');
  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), ['grok_build_acp_unknown_prompt_stop_reason']);
  assert.doesNotMatch(JSON.stringify(diagnostics), /unrecognized_native_reason/u);
  const second = (await Array.fromAsync(session.startTurn({ ...grokBuildTurnCommand(),
    turnId: parseAgentTurnId('second-after-unknown-stop'),
  }).outputs)).at(-1);
  assert.equal(second?.kind === 'event' && second.event.type === 'turn.completed' && second.event.payload.outcome, 'completed');
  assert.equal(harness.peer.launches.length, 1);
});

test('Grok status-only tool updates retain earlier web and collaboration details', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    async onPrompt(turn) {
      for (const [toolCallId, title, rawInput] of [
        ['search', 'web_search', { query: 'native query' }],
        ['fetch', 'web_fetch', { url: 'https://example.com/source' }],
        ['task', 'spawn_subagent', { description: 'native objective' }],
      ] as const) {
        turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId, title, rawInput, status: 'in_progress' } });
        turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' } });
      }
      return done(turn);
    },
  } });
  t.after(harness.cleanup);
  const turn = await harness.startTurn(grokBuildTurnCommand());
  const details = (await Array.fromAsync(turn.outputs)).flatMap((output) =>
    output.kind === 'event' && output.event.type === 'item.completed' && 'details' in output.event.payload
      ? [output.event.payload.details] : []);
  assert.deepEqual(details, [
    { querySummary: 'native query', actionSummary: 'web_search' },
    { actionSummary: 'https://example.com/source' },
    { toolName: 'spawn_subagent', actionSummary: 'native objective' },
  ]);
});

test('Grok empty old text alone does not establish file creation', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    async onPrompt(turn) {
      turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'edit', title: 'search_replace',
        status: 'in_progress', kind: 'edit', content: [
          { type: 'diff', path: 'empty-existing.txt', oldText: '', newText: 'new text' },
          { type: 'diff', path: 'new.txt', oldText: null, newText: 'first text' },
        ] } });
      turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'completed' } });
      return done(turn);
    },
  } });
  t.after(harness.cleanup);
  const turn = await harness.startTurn(grokBuildTurnCommand());
  const items = (await Array.fromAsync(turn.outputs)).flatMap((output) =>
    output.kind === 'event' && output.event.type === 'item.completed' && output.event.payload.itemKind === 'file_change'
      ? [output.event.payload.details] : []);
  assert.deepEqual(items, [{ changes: [
    { path: 'empty-existing.txt', changeKind: 'modified' }, { path: 'new.txt', changeKind: 'created' },
  ] }]);
});
