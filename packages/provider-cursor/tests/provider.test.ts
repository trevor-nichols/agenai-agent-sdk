// ------------------------------------------------------------------------------------------------
//                provider.test.ts - Cursor's public runtime and real SDK call shapes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseAgentConfigurationRevisionId, parseAgentOperationInvocationId, parseAgentOperationId,
  parseAgentSessionId, parseAgentTurnId,
} from '@agen-ai/agent-protocol';
import { type AgentProviderOutput } from '@agen-ai/agent-runtime';
import { runAgentProviderConformance } from '@agen-ai/agent-runtime/testing';
import { createCursorProviderDriver } from '../src/node/index.js';
import { createScriptedCursorSdk, loadCursorFixture, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { capturedTurn } from '../src/testing/fixtures/liveCursor142.js';

import { collect, definition, events, fakeKey, nativeOptions, open, selected, sessionInput, turn } from './support.js';

const fixture = await loadCursorFixture();
test('replays the paid SDK tool, child and usage recording through the validating runtime', async () => {
  const sdk = createScriptedCursorSdk(fixture);
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const outputs = await collect(session.startTurn(turn).outputs);
    assert.equal(outputs.at(-1)?.kind, 'event');
    const observed = events(outputs);
    const completed = observed.flatMap((event) => event.type === 'item.completed' ? [event.payload] : []);
    assert.deepEqual(completed.map((item) => item.itemKind).sort(), [
      'reasoning', 'assistant_message', 'dynamic_tool_call', 'command_execution', 'file_change',
      'dynamic_tool_call', 'reasoning', 'reasoning', 'assistant_message', 'collaboration_tool_call', 'assistant_message',
    ].sort());
    const shell = completed.find((item) => item.itemKind === 'command_execution')!;
    assert.deepEqual(shell.details, { commandSummary: 'printf "cursor-smoke\\n"', exitCode: 0, durationMs: 193 });
    assert.equal(observed.flatMap((event) => event.type === 'content.delta' && event.payload.itemId === shell.itemId ? [event.payload.delta] : []).join(''), 'cursor-smoke\n');
    const file = completed.find((item) => item.itemKind === 'file_change')!;
    assert.deepEqual(file.details?.changes, [{ path: 'output.txt', changeKind: 'created' }]);
    const child = observed.find((event) => event.type === 'collaboration.updated' && event.payload.node.status === 'completed');
    assert(child?.type === 'collaboration.updated');
    assert.equal(child.payload.node.title, 'Confirm fixture color');
    const childDeltas = observed.flatMap((event) => event.type === 'content.delta'
      && event.providerRefs?.conversationId === child.providerRefs?.conversationId ? [event.payload] : []);
    const childText = childDeltas.map(({ delta }) => delta).join('');
    assert.equal(child.payload.node.progress, childText.trim());
    assert.equal(childDeltas.flatMap((delta) => delta.streamKind === 'assistant_text' ? [delta.delta] : []).join(''), '**green**');
    const read = observed.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'dynamic_tool_call'
      && event.providerRefs?.conversationId === child.providerRefs?.conversationId);
    assert.equal(read?.type === 'item.completed' && read.payload.itemKind === 'dynamic_tool_call' && read.payload.details?.actionSummary, '/workspace/input.txt');
    const usage = observed.flatMap((event) => event.type === 'usage.observed' ? [event.payload] : []);
    assert.deepEqual(usage.map((entry) => entry.view.authority), ['authoritative', 'detail']);
    assert.equal(usage[0]?.measurement.kind, 'delta');
    if (usage[0]?.measurement.kind === 'delta') {
      assert.deepEqual(usage[0].measurement.counters.inputTokens, { kind: 'at_least', value: 35365, reasons: ['coverage_unknown'] });
    }
    assert.deepEqual(observed.at(-1)?.type === 'turn.completed' ? observed.at(-1)?.payload : null,
      { outcome: 'completed', structuredOutput: { kind: 'not_requested' } });
    assert.equal(observed.filter((event) => event.type === 'request.opened').length, 0);
    assert.deepEqual(sdk.calls.wire, fixture.rows);
    assert.deepEqual(sdk.calls.send, [{ message: { text: ' Use native tools.\n' }, mode: 'plan' }]);
    await session.close({ reason: 'other' });
  } finally { await registry.dispose(); }
});

test('passes documented native settings on both create and resume, without resetting turn-scoped mode', async () => {
  const sdk = createScriptedCursorSdk(fixture);
  const mcpServers = { echo: { command: 'node', args: ['echo.mjs'] } };
  const { registry, instance } = await open({ sdk: async () => sdk, mcpServers });
  try {
    const input = { ...sessionInput, configuration: {
      kind: 'selected', revision: parseAgentConfigurationRevisionId('selected:1'), catalogRevision: 1,
      selections: [
        { key: 'auto-review', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'enabled' } },
        { key: 'model', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'composer-fixture' } },
        { key: 'model-param.effort', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'high' } },
      ],
    } } as const;
    const session = await instance.adapter.createSession(input);
    assert.equal(session.configuration.kind, 'selectable');
    if (session.configuration.kind !== 'selectable') throw new Error('Missing configuration port.');
    const model = (await session.configuration.listConfiguration()).fields.find((field) => field.key === 'model-param.effort');
    assert.equal(model?.currentValue, 'high');
    await collect(session.startTurn(turn).outputs);
    await collect(session.startTurn({ ...turn, turnId: parseAgentTurnId('turn:agent'), interactionMode: 'default' }).outputs);
    await session.close({ reason: 'other' });
    const resume = instance.adapter.resumption;
    assert.equal(resume.kind, 'supported');
    if (resume.kind !== 'supported') throw new Error('Missing resume.');
    const resumed = await resume.resumeSession({ ...input, sessionId: parseAgentSessionId('session:resume'), binding: session.binding });
    await resumed.close({ reason: 'other' });
    const expected = { apiKey: fakeKey, model: { id: 'composer-fixture', params: [{ id: 'effort', value: 'high' }] }, mcpServers,
      local: { cwd: '/workspace', settingSources: ['project', 'user', 'team', 'mdm', 'plugins'], autoReview: true, onConnectionStateChange: 'observer' } };
    assert.deepEqual(sdk.calls.create.map(nativeOptions), [expected]);
    assert.deepEqual(sdk.calls.resume.map(({ agentId, options }) => ({ agentId, options: nativeOptions(options) })),
      [{ agentId: fixture.agentId, options: expected }]);
    assert.deepEqual(sdk.calls.send.map(({ mode }) => mode), ['plan', 'agent']);
    assert.deepEqual(sdk.calls.close, [fixture.agentId, fixture.agentId]);
  } finally { await registry.dispose(); }
});

test('invokes native manual compaction only through an idle session operation', async () => {
  const sdk = createScriptedCursorSdk(fixture);
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    if (session.operations.kind !== 'supported') throw new Error('Missing operations port.');
    const operations = await session.operations.listOperations();
    assert.deepEqual(operations.operations.map(({ operationId }) => operationId), ['cursor-summarize']);
    const outputs: AgentProviderOutput[] = [];
    const result = await session.operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('compact:1'), operationId: parseAgentOperationId('cursor-summarize'), expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('turn:compact'), onOutput: (output) => { outputs.push(output); },
    });
    assert.equal(result.status, 'completed');
    const summary = (await loadCursorFixture('summary')).result.result;
    assert(summary);
    // The item's summary field holds 2,000 characters; the receipt carries all 2,914.
    assert.equal(result.outputText, summary.trim());
    assert.deepEqual(events(outputs).flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'context_compaction'
      ? [[event.payload.summary, event.payload.details]] : []),
      [[summary.slice(0, 2_000), { trigger: 'manual', summaryPreview: summary.slice(0, 2_000).trim().slice(0, 500).trimEnd() }]]);
  } finally { await registry.dispose(); }
});

test('passes the runtime provider conformance suite', async () => {
  const sdk = createScriptedCursorSdk(fixture);
  const report = await runAgentProviderConformance({
    // Keep the scripted live turn open for the conformance steering assertion.
    driver: createCursorProviderDriver({ credentials: { apiKey: fakeKey }, sdk: async () => sdk, settingSources: [] }),
    definition, workingDirectory: '/workspace', configuration: selected,
    configurationSelection: { key: 'auto-review', expectedCatalogRevision: 1, expectedFieldRevision: 1,
      value: { fieldKind: 'single_select', optionId: 'cursor-default' } },
    operationInvocation: { invocationId: parseAgentOperationInvocationId('compact:conformance'), operationId: parseAgentOperationId('cursor-summarize'), expectedRevision: 1, values: [] },
    createSessionId: sessionInput.sessionId, resumeSessionId: parseAgentSessionId('session:resume'),
    abortedSessionId: parseAgentSessionId('session:abort'), interruptionSessionId: parseAgentSessionId('session:interrupt'),
    turn, interruptionTurn: { ...turn, turnId: parseAgentTurnId('turn:interrupt') }, resolutionFor: () => undefined,
  });
  assert.ok(report.checks.includes('readiness'));
});

test('routes Cursor MCP authorization callbacks without changing the caller’s reply', async () => {
  const sdk = createScriptedCursorSdk(fixture);
  const appeared: unknown[] = [];
  const decision = { kind: 'rejected', reason: 'Line one.\nLine two.' } as const;
  const { registry, instance } = await open({ sdk: async () => sdk,
    onMcpAuthRequest: async (request) => { appeared.push(request); return decision; },
  });
  try {
    await instance.adapter.createSession(sessionInput);
    const native = sdk.calls.create[0]?.local?.onMcpAuthRequest;
    assert(native);
    assert.deepEqual(await native({ serverName: 'project MCP', toolCallId: 'call-1' }), decision);
    assert.deepEqual(await native({ serverName: 'project MCP', toolCallId: fakeKey }), decision);
    assert.deepEqual(appeared[0], { serverName: 'project MCP', toolCallId: 'call-1' });
    assert.deepEqual(appeared[1], { serverName: 'project MCP', toolCallId: fakeKey });
  } finally { await registry.dispose(); }
});

test('accepts a newer SDK and maps simulated denial and persisted request metadata', async () => {
  const rows = [
    { source: 'message', payload: { type: 'request', agent_id: 'agent-fixture', run_id: 'run-fixture', request_id: 'request-fixture' } },
    { source: 'message', payload: { type: 'request', agent_id: 'agent-fixture', run_id: 'run-fixture', request_id: 'request-fixture' } },
    { source: 'delta', payload: { type: 'tool-call-completed', callId: 'blocked-shell', modelCallId: 'model-blocked',
      toolCall: { type: 'shell', args: { command: 'printf smoke' },
        result: { status: 'error', error: { message: 'Auto-review declined this command.' } } },
    } },
  ] satisfies CursorSdkFixtureRow[];
  const sdk = createScriptedCursorSdk({ ...fixture, rows, version: '40.1.0' });
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    const readiness = await registry.checkReadiness(definition.instanceId);
    assert.equal(readiness.version, '40.1.0');
    assert.equal(readiness.status, 'ready');
    assert.equal((readiness.diagnostics.data as {code?: string}).code, 'harness_version_newer_than_recorded');
    const session = await instance.adapter.createSession(sessionInput);
    const published = events(await collect(session.startTurn(turn).outputs));
    assert.deepEqual(published.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []),
      ['cursor_request_unanswerable']);
    assert.deepEqual(published.flatMap((event) => event.type === 'item.completed' ? [[event.payload.itemKind, event.payload.status, event.payload.summary]] : []),
      [['command_execution', 'failed', 'Auto-review declined this command.'], ['assistant_message', 'completed', undefined]]);
    assert.equal(published.filter((event) => event.type === 'request.opened').length, 0);
  } finally { await registry.dispose(); }
});

test('holds native late task activity for the next turn without repeating its tool item', async () => {
  const task = capturedTurn.rows.find((row) => row.source === 'delta' && row.payload.type === 'tool-call-started' && row.payload.toolCall.type === 'task');
  const terminal = capturedTurn.rows.find((row) => row.source === 'delta' && row.payload.type === 'tool-call-completed' && row.payload.toolCall.type === 'task');
  assert(task?.source === 'delta' && terminal?.source === 'delta');
  const sdk = createScriptedCursorSdk({ ...fixture, recordedStream: false, rows: [task] });
  const sends: import('@cursor/sdk').SendOptions[] = [];
  const native = { ...sdk, Agent: { ...sdk.Agent, async create(options: Parameters<typeof sdk.Agent.create>[0]) {
    const agent = await sdk.Agent.create(options);
    return { ...agent, async send(message: Parameters<typeof agent.send>[0], options?: import('@cursor/sdk').SendOptions) {
      if (options) sends.push(options);
      return agent.send(message, options);
    } };
  } } };
  const { registry, instance } = await open({ sdk: async () => native });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const first = events(await collect(session.startTurn(turn).outputs));
    assert.deepEqual(first.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node.status] : []), ['running']);
    await sends[0]?.onDelta?.({ update: terminal.payload });
    const second = events(await collect(session.startTurn({ ...turn, turnId: parseAgentTurnId('turn:late') }).outputs));
    const updates = second.filter((event) => event.type === 'collaboration.updated');
    assert.deepEqual(updates.map(({ payload }) => payload.node.status), ['running', 'completed']);
    const childText = second.flatMap((event) => event.type === 'content.delta' && event.providerRefs?.conversationId
      ? [event.payload.delta] : []).join('');
    assert.equal(childText, 'The user wants me to read input.txt from the workspace and report its color.The input.txt contains "green".**green**');
    assert(updates.every(({ payload }) => payload.node.progress === childText));
  } finally { await registry.dispose(); }
});

test('sends protocol base64 images through the SDK message unchanged', async () => {
  const sdk = createScriptedCursorSdk({ ...fixture, rows: [] });
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=';
    await collect(session.startTurn({ ...turn, parts: [...turn.parts, { type: 'image', source: {
      type: 'base64', data, mediaType: 'image/png', widthPixels: 1, heightPixels: 1,
      byteSize: Buffer.from(data, 'base64').length,
    } }] }).outputs);
    assert.deepEqual(sdk.calls.send[0]?.message, { text: ' Use native tools.\n',
      images: [{ data, mimeType: 'image/png', dimension: { width: 1, height: 1 } }],
    });
  } finally { await registry.dispose(); }
});

test('protected workspace text does not hide the relative paths or file effect', async () => {
  const workspace = sessionInput.workingDirectory;
  const location = workspace + '/src';
  const file = location + '/fixture.ts';
  const rows = [
    { source: 'delta', payload: { type: 'tool-call-completed', callId: 'shell', modelCallId: 'model',
      toolCall: { type: 'shell', args: { command: 'printf fixture', workingDirectory: location },
        result: { status: 'success', value: { stdout: '', stderr: '', exitCode: 0, signal: '', executionTime: 1 } } } } },
    { source: 'delta', payload: { type: 'tool-call-completed', callId: 'edit', modelCallId: 'model',
      toolCall: { type: 'edit', args: { path: file }, result: { status: 'success', value: {
        diffString: '--- /dev/null\n+++ b/src/fixture.ts\n@@ -0,0 +1 @@\n+export {};', linesAdded: 1, linesRemoved: 0,
      } } } } },
  ] satisfies CursorSdkFixtureRow[];
  for (const ordered of [false, true]) for (const crossesBoundary of [false, true]) {
    const sdk = createScriptedCursorSdk({ ...fixture, rows, recordedStream: false }, { ordered });
    const secret = workspace.slice(-4) + (crossesBoundary ? '/src' : '');
    const expected = crossesBoundary ? '[REDACTED]' : 'src';
    const { registry, instance } = await open({ sdk: async () => sdk, extraSecretValues: [secret] });
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const completed = events(await collect(session.startTurn(turn).outputs))
        .flatMap((event) => event.type === 'item.completed' ? [event.payload] : []);
      const shell = completed.find((item) => item.itemKind === 'command_execution');
      const edit = completed.find((item) => item.itemKind === 'file_change');
      assert.deepEqual(edit?.details?.changes, [{ path: expected + '/fixture.ts', changeKind: 'created' }]);
      assert.equal(shell?.details?.workingPath, expected);
      assert.deepEqual(sdk.calls.wire, rows);
    } finally { await registry.dispose(); }
  }
});

test('relative working and file paths preserve ordinary credential suffixes', async () => {
  const secret = 'test-value-0000-relpath-key-xyzw';
  const suffix = '000-relpath-key-xyzw';
  const cwd = sessionInput.workingDirectory;
  for (const ordered of [false, true]) {
    const native = createScriptedCursorSdk({ ...fixture, recordedStream: false, rows: [
      { source: 'delta', payload: { type: 'tool-call-completed', callId: 'shell-path', modelCallId: 'model',
        toolCall: { type: 'shell', args: { command: 'pwd', workingDirectory: cwd + '/' + suffix },
          result: { status: 'success', value: { stdout: '', stderr: '', exitCode: 0, signal: '', executionTime: 1 } } } } },
      { source: 'delta', payload: { type: 'tool-call-completed', callId: 'edit-path', modelCallId: 'model',
        toolCall: { type: 'edit', args: { path: cwd + '/' + suffix + '.md' }, result: { status: 'success', value: {
          diffString: '--- /dev/null\n+++ b/fixture.md\n', linesAdded: 1, linesRemoved: 0,
        } } } } },
    ] }, { ordered });
    const { registry, instance } = await open({ sdk: async () => native, extraSecretValues: [secret] });
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const items = events(await collect(session.startTurn(turn).outputs))
        .flatMap((event) => event.type === 'item.completed' ? [event.payload] : []);
      assert.equal(items.find((item) => item.itemKind === 'command_execution')?.details?.workingPath, suffix);
      assert.deepEqual(items.find((item) => item.itemKind === 'file_change')?.details?.changes, [
        { path: suffix + '.md', changeKind: 'created' },
      ]);
    } finally { await registry.dispose(); }
  }
});
