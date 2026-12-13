// ------------------------------------------------------------------------------------------------
//                protocolCredentials.test.ts - Credential collisions with protocol structure
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentOptions, SDKUserMessage, SendOptions } from '@cursor/sdk';
import { CURSOR_DEFAULT_OPTION } from '../src/index.js';
import { createScriptedCursorSdk, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { collect, definition, events, fakeKey, selected, sessionInput, turn } from './support.js';
import { withCredentialRoute } from './support/credentialRoutes.js';
import { compatibility, fixture, recordings } from './support/recordings.js';

test('Cursor configuration retains fixed and native selector identifiers verbatim', async () => {
  const samples = [['model'], ['auto-review'], ['enabled'], ['disabled'], ['cursor-default'], ['param'],
    ['cursor', 'composer'], ['cursor', 'effort'], ['cursor', 'low']];
  let cases = 0;
  for (const secrets of samples) {
    const sdk = createScriptedCursorSdk({ ...compatibility, agentId: '739-8301', rows: [] });
    await withCredentialRoute('none', sdk, async ({ instance }) => {
      const catalog = await instance.configuration!.listConfiguration();
      const model = catalog.fields.find(({ key }) => key === 'model');
      const parameter = catalog.fields.find(({ key }) => key.startsWith('model-param.'));
      assert(model?.fieldKind === 'single_select' && parameter?.fieldKind === 'single_select');
      const composer = model.options.find(({ optionId }) => optionId !== CURSOR_DEFAULT_OPTION);
      const low = parameter.options.find(({ label }) => label === 'Low');
      assert(composer && low);
      assert.equal(parameter.key, 'model-param.effort');
      assert.equal(composer.optionId, 'composer-fixture');
      assert.equal(low.optionId, 'low');
      const choose = (key: string, optionId: string) => ({ key, fieldRevision: 1, value: { fieldKind: 'single_select', optionId } } as const);
      const defaultModel = secrets.includes(CURSOR_DEFAULT_OPTION);
      const session = await instance.adapter.createSession({ ...sessionInput, configuration: { ...selected, selections: [
        choose('auto-review', 'enabled'), choose('model', defaultModel ? CURSOR_DEFAULT_OPTION : composer.optionId),
        ...(defaultModel ? [] : [choose(parameter.key, low.optionId)]),
      ] } });
      const last = events(await collect(session.startTurn(turn).outputs)).at(-1);
      assert(last?.type === 'turn.completed' && last.payload.outcome === 'completed');
      assert.equal(sdk.calls.create[0]?.local?.autoReview, true);
      assert.deepEqual(sdk.calls.create[0]?.model, defaultModel ? { id: 'auto' } : {
        id: 'composer-fixture', params: [{ id: 'effort', value: 'low' }],
      });
      assert.equal(session.configuration.kind, 'selectable');
      if (!defaultModel) {
        const current = (await session.configuration.listConfiguration()).fields;
        assert.equal(current.find(({ key }) => key === 'model')?.currentValue, composer.optionId);
        assert.equal(current.find(({ key }) => key === parameter.key)?.currentValue, low.optionId);
      }
      const change = await session.configuration.applyConfigurationSelection({ selection: {
        key: 'auto-review', expectedCatalogRevision: 1, expectedFieldRevision: 1,
        value: { fieldKind: 'single_select', optionId: 'disabled' },
      } });
      assert.equal(change.status, 'completed');
      assert.equal(sdk.calls.resume.at(-1)?.options?.local?.autoReview, false);
      cases++;
    }, { extraSecretValues: secrets });
  }
  assert.equal(cases, 9);
});

test('optional native references omit only an exact protected value and preserve the turn', async () => {
  let cases = 0;
  for (const ordered of [false, true]) for (const exact of [false, true]) {
    const callId = exact ? fakeKey : `call-${fakeKey}`;
    const childId = exact ? fakeKey : `agent-${fakeKey}`;
    const ids = { callId, modelCallId: 'model' };
    const args = { description: 'Review', prompt: 'Inspect the fixture' };
    const rows = [
      { source: 'delta', payload: { ...ids, type: 'tool-call-started', toolCall: { type: 'task', args } } },
      { source: 'delta', payload: { ...ids, type: 'tool-call-completed', toolCall: { type: 'task', args,
        result: { status: 'success', value: { agentId: childId, isBackground: false, backgroundReason: 'unspecified' } },
      } } },
    ] satisfies CursorSdkFixtureRow[];
    const sdk = createScriptedCursorSdk({ ...compatibility, rows }, { ordered });
    await withCredentialRoute('none', sdk, async ({ instance }) => {
      const session = await instance.adapter.createSession(sessionInput);
      const output = events(await collect(session.startTurn(turn).outputs));
      const last = output.at(-1);
      assert(last?.type === 'turn.completed' && last.payload.outcome === 'completed');
      const child = output.findLast((event) => event.type === 'collaboration.updated');
      assert(child?.type === 'collaboration.updated' && child.payload.node.status === 'completed');
      assert.deepEqual(child.providerRefs, exact ? undefined : { itemId: callId, conversationId: childId });
      const warnings = output.flatMap((event) => event.type === 'runtime.warning' && event.payload.code === 'cursor_optional_identifier_private'
        ? [event.payload.context?.operation] : []).sort();
      assert.deepEqual(warnings, exact ? ['conversationId', 'itemId'] : []);
      assert.deepEqual(sdk.calls.wire, rows);
      cases++;
    }, { extraSecretValues: [fakeKey] });
  }
  assert.equal(cases, 4);
});

test('a protected value equal to application turn and session IDs leaves every recording intact', async (t) => {
  let cases = 0;
  const applicationSession = parseAgentSessionId('1');
  const applicationTurn = parseAgentTurnId('1');
  for (const recording of recordings) for (const ordered of [false, true]) {
    const rows = [...recording.rows, { source: 'delta', payload: {
      type: 'tool-call-started', modelCallId: 'model', callId: '1',
      toolCall: { type: 'shell', args: { command: 'printf refusal' } },
    } }] as const;
    const sdk = createScriptedCursorSdk({ ...recording, rows }, { ordered });
    await withCredentialRoute('none', sdk, async ({ instance }) => {
      const session = await instance.adapter.createSession({ ...sessionInput, sessionId: applicationSession });
      assert.equal(session.binding.conversationId, recording.agentId);
      const output = events(await collect(session.startTurn({ ...turn, turnId: applicationTurn }).outputs));
      assert(output.every((event) => event.sessionId === applicationSession && event.turnId === applicationTurn), recording.origin);
      const end = output.at(-1);
      assert(end?.type === 'turn.completed');
      assert.equal(end.payload.outcome, recording.result.status === 'error' ? 'failed'
        : recording.result.status === 'cancelled' ? 'canceled' : 'completed');
      const warnings = output.flatMap((event, index) => event.type === 'runtime.warning'
        && event.payload.code === 'cursor_optional_identifier_private' ? [index] : []);
      assert.equal(warnings.length, 1, recording.origin);
      assert(warnings[0]! < output.length - 1, recording.origin);
      assert(output.every((event) => event.providerRefs?.itemId !== '1'));
      assert.deepEqual(sdk.calls.wire, rows);
      cases++;
    }, { extraSecretValues: ['1'] });
  }
  assert.equal(cases, 20);
  t.diagnostic(`${cases} recording replays with exact application IDs and ordered refusal warnings`);
  const sdk = createScriptedCursorSdk({ ...compatibility, agentId: '1', rows: [] });
  await withCredentialRoute('none', sdk, async ({ instance }) => {
    const first = await instance.adapter.createSession({ ...sessionInput, sessionId: applicationSession });
    assert.equal(first.binding.conversationId, '1');
    await first.close({ reason: 'idle' });
    assert(instance.adapter.resumption.kind === 'supported');
    const resumed = await instance.adapter.resumption.resumeSession({ ...sessionInput, binding: first.binding });
    assert.deepEqual(resumed.binding, first.binding);
    assert.equal(sdk.calls.resume.at(-1)?.agentId, '1');
    const end = events(await collect(resumed.startTurn({ ...turn, turnId: applicationTurn }).outputs)).at(-1);
    assert(end?.type === 'turn.completed' && end.turnId === '1' && end.payload.outcome === 'completed');
  }, { extraSecretValues: ['1'] });
});

test('a newer SDK reports undeclared fields by position and keeps their values out of evidence', async (t) => {
  const unrecognized = `new-field:${fakeKey}`;
  const callId = `native-call:${fakeKey}\n`;
  const mapKey = `private-workspace:${fakeKey}`;
  const rows = [
    { source: 'message', payload: { type: 'assistant', agent_id: compatibility.agentId,
      run_id: compatibility.result.id, noticeDigest: unrecognized, message: { role: 'assistant',
        observationMetadata: { stepId: unrecognized, noticeDigest: unrecognized },
        content: [{ type: 'text', text: 'Native text', id: unrecognized, stepId: unrecognized },
          { type: 'tool_use', id: 'native-use', name: 'mcp', input: { futureId: unrecognized } }],
      } } },
    { source: 'delta', callbackFields: { envelopeDigest: unrecognized }, payload: {
      type: 'tool-call-completed', callId, modelCallId: 'native-model-call', rootDigest: unrecognized,
      toolCall: { type: 'grep', args: { pattern: 'fixture' }, result: { status: 'success', value: {
        workspaceResults: {
          [mapKey]: { type: 'files', stepId: unrecognized, output: { files: [], count: 0, extraLabel: unrecognized } },
        },
      } } },
    } },
  ] as const;
  const result = { ...compatibility.result, git: { branches: [
    { repoUrl: 'https://example.com/fixture', branch: 'main', stepId: unrecognized },
  ] }, resultMetadata: { futureDigest: unrecognized } };
  const paths = [
    'stream.noticeDigest', 'stream.message.observationMetadata',
    'stream.message.content[].id', 'stream.message.content[].stepId',
    'delta.envelopeDigest', 'delta.update.rootDigest',
    'delta.update.toolCall.result.value.workspaceResults.*.stepId',
    'delta.update.toolCall.result.value.workspaceResults.*.output.extraLabel',
    'runResult.git.branches[].stepId', 'runResult.resultMetadata',
  ].sort();
  let cases = 0;
  for (const ordered of [false, true]) for (const policy of ['absent', 'refuse', 'throw'] as const) {
    const fixtureRows = [rows[0], ...rows];
    const sdk = createScriptedCursorSdk({ ...compatibility, rows: fixtureRows, result, version: '99.0.0' }, { ordered });
    const diagnostics: Array<{ reasonCode: string; fieldPath?: string }> = [];
    const seen: string[] = [];
    await withCredentialRoute('none', sdk, async ({ registry, instance }) => {
      assert.equal((await registry.checkReadiness(definition.instanceId)).version, '99.0.0');
      const session = await instance.adapter.createSession(sessionInput);
      const outputs = await collect(session.startTurn(turn).outputs);
      const serialized = JSON.stringify(outputs);
      assert(!serialized.includes(unrecognized), 'Unknown fields must not be published as evidence');
      assert(!JSON.stringify(seen).includes(fakeKey), 'Native identifiers and extensions bypass the display policy');
      assert(serialized.includes(JSON.stringify({ itemId: callId })), 'Known native call IDs survive byte-for-byte');
      const declaredPaths = ordered ? [...paths, 'stream.result.value.workspaceResults.*.stepId',
        'stream.result.value.workspaceResults.*.output.extraLabel'].sort() : paths;
      assert.deepEqual(diagnostics.filter(({ reasonCode }) => reasonCode === 'cursor_native_field_unknown')
        .map(({ fieldPath }) => fieldPath).sort(), declaredPaths);
      assert(!JSON.stringify(diagnostics).includes(fakeKey), 'Diagnostic paths omit native map keys and values');
      const end = events(outputs).at(-1);
      assert(end?.type === 'turn.completed' && end.payload.outcome === 'completed');
      assert.deepEqual(sdk.calls.wire, fixtureRows);
      cases++;
    }, { extraSecretValues: [fakeKey], onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); },
      ...(policy === 'absent' ? {} : { displayPolicy(value: string) {
        seen.push(value);
        if (policy === 'throw') throw new Error('Policy refused text.');
        return undefined;
      } }) });
  }
  assert.equal(cases, 6);
  t.diagnostic(`${cases} replays, ${paths.length} distinct undeclared paths per replay`);
});

test('fields from a different native union member never reach a mapper', async () => {
  const foreign = 'Unexpected field from another union member.';
  const context = { agent_id: compatibility.agentId, run_id: compatibility.result.id };
  const args = { command: 'printf ok' };
  const result = { status: 'success', error: foreign, value: { exitCode: 0, signal: '', stdout: 'ok', stderr: '', executionTime: 1 } };
  const completion = { type: 'tool-call-completed', callId: 'native-shell', modelCallId: 'native-model',
    toolCall: { type: 'shell', args, result } };
  const child = { callId: 'native-task', modelCallId: 'native-model' };
  const cases: readonly { rows: typeof compatibility.rows; paths: readonly string[]; failed?: boolean; connection?: boolean }[] = [
    { rows: [{ source: 'delta', payload: completion }], paths: ['delta.update.toolCall.result.error'] },
    { rows: [{ source: 'delta', payload: { ...child, type: 'tool-call-delta', taskUpdate: completion } }],
      paths: ['delta.update.taskUpdate.toolCall.result.error'] },
    { rows: [{ source: 'message', payload: { ...context, type: 'tool_call', call_id: completion.callId,
      name: 'shell', status: 'completed', args, result } }], paths: ['stream.result.error'] },
    { rows: [{ source: 'message', payload: { ...context, type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'native-tool', input: {}, name: 'shell', text: foreign }] },
    } }], paths: ['stream.message.content[].text'] },
    { rows: [], paths: ['connection.trigger'], connection: true },
    { rows: [], paths: ['runResult.error.cause'], failed: true },
  ];
  for (const { rows, paths, failed, connection } of cases) {
    const error = { message: 'Native failure', cause: foreign };
    const scripted = createScriptedCursorSdk({ ...compatibility, rows, recordedStream: true, version: '99.0.0',
      result: failed ? { ...compatibility.result, status: 'error', error } : compatibility.result });
    const sdk = connection ? { ...scripted, Agent: { ...scripted.Agent, async create(options: AgentOptions) {
      const agent = await scripted.Agent.create(options);
      return { ...agent, async send(message: string | SDKUserMessage, input?: SendOptions) {
        const mispositioned = { state: 'connected' as const, trigger: { errorClass: foreign, stallAborted: true } };
        input?.local?.onConnectionStateChange?.(mispositioned);
        return agent.send(message, input);
      } };
    } } } : scripted;
    const diagnostics: Array<{ reasonCode: string; fieldPath?: string }> = [];
    const seen: string[] = [];
    await withCredentialRoute('none', sdk, async ({ instance }) => {
      const session = await instance.adapter.createSession(sessionInput);
      const outputs = await collect(session.startTurn(turn).outputs);
      assert(!JSON.stringify([outputs, seen]).includes(foreign), paths.join());
      assert.equal(events(outputs).findLast((event) => event.type === 'turn.completed')?.payload.outcome, failed ? 'failed' : 'completed');
      assert.deepEqual(scripted.calls.wire, rows);
    }, { onDiagnostic(entry) { diagnostics.push(entry); }, displayPolicy(value) { seen.push(value); return value; } });
    assert.deepEqual(diagnostics.filter(({ reasonCode }) => reasonCode === 'cursor_native_field_unknown')
      .map(({ fieldPath }) => fieldPath), paths);
  }
});

test('native call IDs outside the reference grammar survive verbatim in paid observation evidence', async () => {
  const call = fixture.rows.flatMap(({ payload }) => payload && typeof payload === 'object' && 'callId' in payload
    && typeof payload.callId === 'string' && payload.callId.includes('\n') ? [payload.callId] : [])[0];
  assert(call);
  for (const ordered of [false, true]) {
    const sdk = createScriptedCursorSdk(fixture, { ordered });
    await withCredentialRoute('none', sdk, async ({ instance }) => {
      const session = await instance.adapter.createSession(sessionInput);
      const output = await collect(session.startTurn(turn).outputs);
      const last = events(output).at(-1);
      assert(last?.type === 'turn.completed' && last.payload.outcome === 'completed');
      assert(output.some((entry) => entry.kind === 'event' && entry.evidence?.source === 'cursor.native_identifiers'
        && JSON.stringify(entry.evidence.data) === JSON.stringify({ itemId: call })));
    });
  }
});

test('published artifact digests retain their exact value when it also appears in the credential set', async () => {
  const markdown = '# Plan\n\nReview the fixture.\n';
  const sha = createHash('sha256').update(markdown).digest('hex');
  const rows = [{ source: 'delta', payload: { type: 'tool-call-completed', modelCallId: 'model', callId: 'plan',
    toolCall: { type: 'createPlan', args: { plan: markdown }, result: { status: 'success', value: {} } },
  } }] satisfies CursorSdkFixtureRow[];
  const sdk = createScriptedCursorSdk({ ...compatibility, rows });
  await withCredentialRoute('none', sdk, async ({ instance }) => {
    const session = await instance.adapter.createSession(sessionInput);
    const output = await collect(session.startTurn(turn).outputs);
    const artifact = output.find((entry) => entry.kind === 'artifact');
    assert(artifact?.candidate.source.kind === 'bytes');
    assert.equal(Buffer.from(artifact.candidate.source.bytes).toString('utf8'), markdown);
    assert.deepEqual(artifact.candidate.descriptor.digest, { algorithm: 'sha256', value: sha });
  }, { extraSecretValues: [sha] });
});
