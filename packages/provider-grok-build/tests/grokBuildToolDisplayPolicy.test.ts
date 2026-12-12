// ------------------------------------------------------------------------------------------------
//                grokBuildToolDisplayPolicy.test.ts - Optional publication policy over turns
// ------------------------------------------------------------------------------------------------

import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

import assert from 'node:assert/strict';
import test from 'node:test';

import { type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import { createGrokBuildAdapterHarness, GROK_BUILD_EDIT_OPTIONS, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';

/** Drains a turn, answering every approval with Grok's once-only allow option. */
async function runAllowingOnce(execution: AgentProviderTurnExecution): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const output of execution.outputs as AsyncIterable<AgentProviderOutput>) {
    if (output.kind !== 'event') continue;
    events.push(output.event);
    if (output.event.type === 'request.opened' && output.event.payload.request.requestKind === 'approval') {
      const request = output.event.payload.request;
      const once = request.options.find((option) => option.decision === 'approved' && option.consequence.kind === 'scoped');
      assert.ok(once);
      void execution.resolveRequest({ resolution: { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: once.optionId } });
    }
  }
  return events;
}

const CREDENTIAL_URLS = [
  ['https://deploy:hunter2-pass@internal.example.com/build.tar.gz', 'hunter2-pass'],
  ['https://bucket.s3.amazonaws.com/report.csv?X-Amz-Expires=300&X-Amz-Signature=5f1c0a9e7d3b', '5f1c0a9e7d3b'],
  ['https://cdn.example.com/file.bin?sv=2024&sig=9a8b7c6d5e', '9a8b7c6d5e'],
  ['https://api.example.com/v1/export?token=q1w2e3r4t5', 'q1w2e3r4t5'],
] as const;

test('the display policy receives raw multiline title and command text in their display roles', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { displayPolicy(value, { kind, field }) {
      if (kind === 'display' && field === 'title' && value === 'First line\nSecond line') return 'Safe tool title';
      if (kind === 'display' && field === 'commandSummary' && value === 'First command\nSecond command') return 'Safe command summary';
      return value;
    } },
    script: { async onPrompt(turn) {
      const { sessionId } = turn.prompt.params as { sessionId: string };
      const toolCallId = 'raw-multiline';
      turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId,
        title: 'First line\nSecond line', kind: 'execute', rawInput: { command: 'First command\nSecond command' },
      } });
      turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' } });
      return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
    } },
  });
  t.after(harness.cleanup);
  const events = await runAllowingOnce(await harness.startTurn(grokBuildTurnCommand()));
  assert.deepEqual(events.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution'
    ? [[event.payload.title, event.payload.details]] : []), [['Safe tool title', { commandSummary: 'Safe command summary' }]]);
});

test('default Grok tool text preserves the native command and title line breaks within protocol limits', async (t) => {
  const title = 'Execute two commands\nin one shell';
  const command = 'printf first\nprintf ' + 'x'.repeat(620);
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { async onPrompt(turn) {
    const { sessionId } = turn.prompt.params as { sessionId: string };
    const toolCallId = 'multiline-command';
    turn.notify('session/update', { sessionId, update: {
      sessionUpdate: 'tool_call', toolCallId, title, kind: 'execute', rawInput: { command },
    } });
    turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' } });
    return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
  } } });
  t.after(harness.cleanup);
  const events = await runAllowingOnce(await harness.startTurn(grokBuildTurnCommand()));
  assert.deepEqual(events.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution'
    ? [[event.payload.title, event.payload.details]] : []), [[title, { commandSummary: command }]]);
});

for (const mode of ['native text', 'display policy'] as const) {
  test(`Grok subagent title and objective preserve ${mode} with interior line breaks`, async (t) => {
    const raw = 'Inspect line one\nInspect line two';
    const replacement = 'Review line one\nReview line two';
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      ...(mode === 'display policy' ? { provider: { displayPolicy(value, { kind }) {
        return kind === 'display' && value === raw ? replacement : value;
      } } } : {}),
      script: { async onPrompt(turn) {
        const { sessionId } = turn.prompt.params as { sessionId: string };
        turn.notify('_x.ai/session_notification', { sessionId, update: {
          sessionUpdate: 'subagent_spawned', child_session_id: 'multiline-child', parent_session_id: sessionId, description: raw,
        } });
        return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
      } },
    });
    t.after(harness.cleanup);
    const events = await runAllowingOnce(await harness.startTurn(grokBuildTurnCommand()));
    const expected = mode === 'display policy' ? replacement : raw;
    assert.deepEqual(events.flatMap((event) => event.type === 'collaboration.updated'
      ? [[event.payload.node.title, event.payload.node.objective]] : []), [[expected, expected]]);
  });
}

/** `kind` is the ACP tool kind; `grokKind` is Grok's own, in `_meta`, as Grok 1.0.77 reports its subagent tool. */
function credentialUrlTools(url: string, index: number): readonly {
  id: string; name: string; kind: string; grokKind?: string; title: string; rawInput: Record<string, string>;
}[] {
  return [
    { id: `call-command-${index}`, name: 'run_terminal_command', kind: 'execute', title: `Execute \`curl -fsSL ${url}\``, rawInput: { command: `curl -fsSL ${url}` } },
    { id: `call-fetch-${index}`, name: 'web_fetch', kind: 'fetch', title: `Fetch ${url}`, rawInput: { url } },
    { id: `call-write-${index}`, name: 'write', kind: 'edit', title: `Write ${url}`, rawInput: { file_path: url, content: 'mirror' } },
    { id: `call-subagent-${index}`, name: 'spawn_subagent', kind: 'other', grokKind: 'task', title: `Mirror ${url}`,
      rawInput: { description: `Mirror ${url}`, prompt: `Download ${url}` } },
  ];
}

test('a command, web fetch, file and subagent carrying a credential URL reach the member and their prompts without it', async () => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { displayPolicy: createRedactingDisplayPolicy() },
    script: {
      async onPrompt(turn) {
        const sessionId = (turn.prompt.params as { sessionId: string }).sessionId;
        for (const [index, [url]] of CREDENTIAL_URLS.entries()) {
          for (const tool of credentialUrlTools(url, index)) {
            const toolCall = { toolCallId: tool.id, title: tool.title, kind: tool.kind, rawInput: tool.rawInput,
              _meta: { 'x.ai/tool': { version: 1, name: tool.name, kind: tool.grokKind ?? tool.kind, namespace: 'grok_build' }, 'x.ai/requestingSessionId': sessionId } };
            turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', status: 'pending', ...toolCall } });
            await turn.request('session/request_permission', { sessionId, toolCall, options: GROK_BUILD_EDIT_OPTIONS.map((option) => ({ ...option })) });
          }
          turn.notify('_x.ai/session_notification', { sessionId, update: {
            sessionUpdate: 'subagent_spawned', subagent_id: `child-${index}`, child_session_id: `child-${index}`,
            parent_session_id: sessionId, subagent_type: 'general-purpose', description: `Mirror ${url}`,
          } });
        }
        return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
      },
    },
  });
  try {
    const events = await runAllowingOnce(await harness.startTurn(grokBuildTurnCommand()));
    assert.equal(events.at(-1)?.type, 'turn.completed');
    const published = JSON.stringify(events);
    assert.deepEqual(CREDENTIAL_URLS.flatMap(([, secret]) => published.includes(secret) ? [secret] : []), []);
    assert.deepEqual(events.flatMap((event) => event.type === 'item.started'
      ? [[event.payload.itemKind, event.payload.title, 'details' in event.payload ? event.payload.details : undefined]] : []),
      CREDENTIAL_URLS.flatMap(() => [
        ['command_execution', '[REDACTED]', { commandSummary: '[REDACTED]' }],
        ['web_search', '[REDACTED]', { actionSummary: '[REDACTED]' }],
        ['file_change', '[REDACTED]', undefined],
        ['collaboration_tool_call', '[REDACTED]', { toolName: 'spawn_subagent', actionSummary: '[REDACTED]' }],
      ]));
    assert.deepEqual(events.flatMap((event) => event.type === 'request.opened' && event.payload.request.requestKind === 'approval'
      ? [[event.payload.request.subject.kind, event.payload.request.subject.title]] : []),
      CREDENTIAL_URLS.flatMap(() => [['command', '[REDACTED]'], ['tool', '[REDACTED]'], ['file_change', '[REDACTED]'], ['tool', '[REDACTED]']]));
    assert.deepEqual([...new Set(events.flatMap((event) => event.type === 'collaboration.updated'
      ? [[event.payload.node.title, event.payload.node.objective].join(' | ')] : []))], ['general-purpose | Delegated Grok task.']);
  } finally {
    await harness.cleanup();
  }
});

test('Grok\'s plan and usage model carrying a credential reach the member without it, and usage still counts', async () => {
  const xaiKey = 'xai-Q1w2E3r4T5y6U7i8';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { displayPolicy: createRedactingDisplayPolicy() },
    script: {
      async onPrompt(turn) {
        const sessionId = (turn.prompt.params as { sessionId: string }).sessionId;
        turn.notify('session/update', { sessionId, update: { sessionUpdate: 'plan', entries: [
          { content: `Fetch ${CREDENTIAL_URLS[0][0]} with ${xaiKey}`, status: 'completed', priority: 'high' },
          // A signed query outside an http(s) URL, which the shared redactor leaves in place.
          { content: `Verify cdn.example.com/file.bin?sig=${CREDENTIAL_URLS[2][1]}`, status: 'in_progress', priority: 'medium' },
          { content: 'Report back', status: 'pending', priority: 'low' },
        ] } });
        turn.notify('_x.ai/session_notification', { sessionId, update: {
          sessionUpdate: 'turn_completed', prompt_id: turn.promptId,
          usage: { inputTokens: 10, outputTokens: 2, modelCalls: 1, modelUsage: { [`grok-mirror?token=${CREDENTIAL_URLS[3][1]}`]: {} } },
        } });
        return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
      },
    },
  });
  try {
    const events = await runAllowingOnce(await harness.startTurn(grokBuildTurnCommand()));
    const published = JSON.stringify(events);
    assert.deepEqual([...CREDENTIAL_URLS.map(([, secret]) => secret), xaiKey].filter((secret) => published.includes(secret)), []);
    assert.deepEqual(events.flatMap((event) => event.type === 'turn.plan.updated'
      ? [event.payload.steps.map((step) => [step.text, step.status])] : []), [[
      ['Fetch [redacted-url] with [redacted]', 'completed'], ['[REDACTED]', 'in_progress'], ['Report back', 'pending'],
    ]]);
    const usage = events.flatMap((event) => event.type === 'usage.observed' ? [event.payload.measurement] : []);
    assert.equal(usage.length, 1);
    assert.ok(usage[0]?.kind === 'snapshot');
    assert.deepEqual(usage[0].attribution, { kind: 'unknown' });
    assert.deepEqual(usage[0].counters.inputTokens, { kind: 'at_least', value: 10, reasons: ['coverage_unknown'] });
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.cleanup();
  }
});

