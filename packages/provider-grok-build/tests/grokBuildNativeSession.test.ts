// ------------------------------------------------------------------------------------------------
//                grokBuildNativeSession.test.ts - Recorded native Grok turns through the real adapter
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentConfigurationRevisionId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import { createGrokBuildAdapterHarness, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { GROK_BUILD_RECORDED_INITIALIZE, grokBuildConfigOption, readGrokBuildFixture, replayGrokBuildTurn, type GrokBuildRecordedStep } from '@agen-ai/provider-grok-build/testing';

type Recorded = { readonly sessionNew: Record<string, unknown>; readonly turn: readonly GrokBuildRecordedStep[] };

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

function recordedHarness(path: string) {
  let workspace = '';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      sessionNew: readGrokBuildFixture<Recorded>(path).sessionNew as never,
      onPrompt: (turn) => replayGrokBuildTurn(turn, readGrokBuildFixture<Recorded>(path, workspace).turn),
    },
  });
  workspace = harness.workspaceRoot;
  return harness;
}

test('a recorded Grok turn maps its native tools, its own prompt options and its subagent', async () => {
  const harness = recordedHarness('v1.0.77/native-turn.json');
  try {
    const session = await harness.createSession();
    const events = await runAllowingOnce(session.startTurn(grokBuildTurnCommand()));
    const started = events.flatMap((event) => event.type === 'item.started' ? [event.payload] : []);
    const completed = events.flatMap((event) => event.type === 'item.completed' ? [event.payload] : []);
    assert.deepEqual(
      started.filter((item) => item.itemKind !== 'reasoning' && item.itemKind !== 'assistant_message').map((item) => item.itemKind),
      ['dynamic_tool_call', 'file_change', 'command_execution', 'collaboration_tool_call'],
    );
    assert.deepEqual(completed.find((item) => item.itemKind === 'file_change')?.details, { changes: [{ path: 'hello.txt', changeKind: 'created' }] });
    assert.deepEqual(completed.find((item) => item.itemKind === 'command_execution')?.details, { commandSummary: 'ls', workingPath: '.', exitCode: 0 });
    assert.equal(events.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output'
      ? [event.payload.delta] : []).join(''), 'hello.txt\nnotes.txt\n');
    assert.deepEqual(completed.find((item) => item.itemKind === 'dynamic_tool_call')?.details, { toolName: 'read_file' });

    const approvals = events.flatMap((event) =>
      event.type === 'request.opened' && event.payload.request.requestKind === 'approval' ? [event.payload.request] : []);
    assert.deepEqual(approvals.map((request) => request.options.map((option) => [option.optionId, option.decision, option.consequence.kind])), [
      [['allow-edits-session', 'approved', 'provider_managed_remembrance'], ['allow-once', 'approved', 'scoped'], ['reject-once', 'denied', 'scoped']],
      [['allow-once', 'approved', 'scoped'], ['reject-once', 'denied', 'scoped']],
    ]);
    const answers = harness.peer.received.filter((message) => message.method === undefined && message.result !== undefined);
    assert.deepEqual(answers.map((message) => message.result), [
      { outcome: { outcome: 'selected', optionId: 'allow-once' } },
      { outcome: { outcome: 'selected', optionId: 'allow-once' } },
    ]);

    const nodes = events.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node] : []);
    assert.deepEqual(nodes.map((node) => [node.status, node.title, node.role, node.parentCollaborationId]), [
      ['running', 'Read hello.txt contents', 'delegate', undefined],
      ['running', 'Read hello.txt contents', 'delegate', undefined],
      ['completed', 'Read hello.txt contents', 'delegate', undefined],
    ]);
    // The parent's turn total already includes its subagent, whose own turn_completed is not counted again.
    const usage = events.flatMap((event) => event.type === 'usage.observed' ? [event.payload] : []);
    assert.deepEqual(usage.map(({ view }) => [view.viewId, view.population.descendants]),
      [['grok-build-turn-completed-bound', 'included']]);
    const measured = usage[0]?.measurement;
    assert.ok(measured?.kind === 'snapshot');
    assert.deepEqual(measured.counters.modelCalls, { kind: 'at_least', value: 7, reasons: ['coverage_unknown'] });
    assert.deepEqual(measured.counters.inputTokens, { kind: 'at_least', value: 122_499, reasons: ['coverage_unknown'] });
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.cleanup();
  }
});

test('the driver launches grok agent stdio in the real workspace with Grok\'s auth provider and no client fs or terminal', async () => {
  const command = 'fixture-auth-provider';
  const harness = createGrokBuildAdapterHarness('permission', [], [], { provider: { credentials: { authProviderCommand: command } } });
  try {
    await harness.createSession();
    const [launch] = harness.peer.launches;
    assert.equal(launch?.command, harness.binaryPath);
    assert.deepEqual(launch?.args, ['agent', 'stdio']);
    assert.equal(launch?.cwd, harness.workspaceRoot);
    assert.equal(launch?.env.GROK_AUTH_PROVIDER_COMMAND, command);
    assert.equal(launch?.env.XAI_API_KEY, undefined);
    assert.equal(launch?.env.GROK_HOME, undefined);
    const initialize = harness.peer.received.find((message) => message.method === 'initialize');
    assert.deepEqual((initialize?.params as Record<string, unknown>).clientCapabilities, {
      _meta: { 'x.ai/folderTrust': { interactive: true } },
    });
    assert.deepEqual(harness.peer.received.find((message) => message.method === 'authenticate')?.params, { methodId: 'grok.com' });
    assert.deepEqual(harness.peer.received.find((message) => message.method === 'session/new')?.params, { cwd: harness.workspaceRoot, mcpServers: [] });
  } finally {
    await harness.cleanup();
  }
});

test('a chosen permission mode is Grok\'s own launch flag, and Grok default passes none', async () => {
  const harness = createGrokBuildAdapterHarness('permission', [], [], {
    script: { sessionLoad: { configOptions: [grokBuildConfigOption('permission_mode', 'auto')] } },
    configuration: {
      kind: 'selected',
      revision: parseAgentConfigurationRevisionId('grok-configuration-2'),
      catalogRevision: 1,
      selections: [{ key: 'permission_mode', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'auto' } }],
    },
  });
  try {
    await harness.openSession();
    assert.deepEqual(harness.peer.launches[0]?.args, ['--permission-mode', 'auto', 'agent', 'stdio']);
    assert.deepEqual(harness.peer.received.find((message) => message.method === 'session/load')?.params,
      { cwd: harness.workspaceRoot, mcpServers: [], sessionId: '01a1ec22-3a8f-7e92-a7db-38725e98671c' });
  } finally {
    await harness.cleanup();
  }
});

test('Grok default leaves the session\'s own model and effort alone, fresh or resumed, while a chosen model is sent', async () => {
  const recorded = GROK_BUILD_RECORDED_INITIALIZE();
  // Grok's session/new can name another model and effort than its initialize did.
  const sessionNew = { ...(recorded.sessionNew as Record<string, never>), configOptions: [
    grokBuildConfigOption('model', 'grok-4.7-build-fast'), grokBuildConfigOption('reasoning_effort', 'low'),
  ] };
  for (const [resumedModel, selection, expected] of [
    [null, undefined, []],
    ['grok-4.5', undefined, []],
    ['grok-4.6', undefined, []],
    ['grok-4.5', 'grok-4.6', [['model', 'grok-4.6']]],
  ] as const) {
    const harness = createGrokBuildAdapterHarness('permission', [], [], {
      script: { sessionNew: sessionNew as never, sessionLoad: { models: { currentModelId: resumedModel, availableModels: [] } } },
      configuration: {
        kind: 'selected',
        revision: parseAgentConfigurationRevisionId('grok-configuration-3'),
        catalogRevision: 1,
        selections: selection === undefined ? [] : [{ key: 'model', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: selection } }],
      },
    });
    try {
      await (resumedModel === null ? harness.createSession() : harness.openSession());
      const sent = harness.peer.received.filter((message) => message.method === 'session/set_config_option')
        .map((message) => [(message.params as Record<string, unknown>).configId, (message.params as Record<string, unknown>).value]);
      assert.deepEqual(sent, expected, `${selection ?? 'grok-default'} with a session on ${resumedModel ?? 'session/new'}`);
    } finally {
      await harness.cleanup();
    }
  }
});

test('a member\'s slash prompt reaches Grok byte for byte, so Grok runs its own command or skill', async () => {
  const harness = createGrokBuildAdapterHarness('scripted');
  try {
    const events = await runAllowingOnce(await harness.startTurn({
      ...grokBuildTurnCommand(), summary: '/review', parts: [{ type: 'text', text: '/review src/app.ts --strict' }],
    }));
    assert.equal(events.at(-1)?.type, 'turn.completed');
    const prompt = harness.peer.received.find((message) => message.method === 'session/prompt');
    assert.deepEqual((prompt?.params as { prompt: unknown }).prompt, [{ type: 'text', text: '/review src/app.ts --strict' }]);
  } finally {
    await harness.cleanup();
  }
});

test('a response to a request the provider never sent leaves the session running and is reported once, in its turn', async () => {
  let stray = true;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      async onPrompt(turn) {
        // Grok 1.0.88 in an empty GROK_HOME answers a `skills-reload` request no client sent.
        if (stray) turn.respond('skills-reload', {});
        stray = false;
        return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
      },
    },
  });
  const warnings = (events: readonly AgentEvent[]) => events.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []);
  try {
    const first = await runAllowingOnce(await harness.startTurn(grokBuildTurnCommand()));
    assert.equal(first.at(-1)?.type, 'turn.completed');
    assert.deepEqual(warnings(first), ['grok_build_unmatched_response_ignored']);
    const second = await runAllowingOnce(await harness.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId('5') }));
    assert.equal(second.at(-1)?.type, 'turn.completed');
    assert.deepEqual(warnings(second), []);
    assert.equal(harness.peer.launches.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test('a Grok newer than any recorded release runs and reports its own version', async () => {
  const harness = createGrokBuildAdapterHarness('permission', [], [], {
    version: '1.0.99',
    script: { initialize: (recorded) => ({ ...recorded, _meta: { ...(recorded._meta as Record<string, never>), agentVersion: '1.0.99' } }) },
  });
  try {
    const events = await runAllowingOnce(await harness.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId('newer-1') }));
    assert.equal(events.at(-1)?.type, 'turn.completed');
    assert.deepEqual(harness.permissionDecisions, ['allow-once']);
  } finally {
    await harness.cleanup();
  }
});
