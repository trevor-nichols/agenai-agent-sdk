// ------------------------------------------------------------------------------------------------
//                nativeOutcome.test.ts - Settlement and degradation from the installed SDK
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { ToolCall } from '@cursor/sdk';
import { createScriptedCursorSdk, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';
import { local } from './support/installed.js';

test('a future callback result status cannot hide the installed SDK’s known tool error', async (t) => {
  const error = { status: 'error', error: { message: 'Shell executor refused this request.' } } as const;
  const app = await local(t, async (send) => {
    await send({ type: 'tool-call-completed', callId: 'failed-shell', modelCallId: 'model', toolCall: {
      type: 'shell', args: { command: 'printf fixture' }, result: error,
    } });
  });
  const native = await app.sdk();
  for (const changed of [false, true]) {
    const { registry, instance } = await open({ sdk: async () => ({ ...native, Agent: { ...native.Agent,
      async create(options) {
        const agent = await native.Agent.create(options);
        const send = agent.send.bind(agent);
        const patched: typeof agent.send = (message, opts) => send(message, { ...opts, onDelta(frame) {
          if (changed && frame.update.type === 'tool-call-completed' && frame.update.toolCall.type === 'shell') {
            // Change only the copy delivered to the provider's callback.
            const update = structuredClone(frame.update);
            assert(update.toolCall.result);
            Reflect.set(update.toolCall.result, 'status', 'future_error_status');
            return opts?.onDelta?.({ ...frame, update });
          }
          return opts?.onDelta?.(frame);
        } });
        assert(Reflect.set(agent, 'send', patched));
        return agent;
      },
    } }) });
    try {
      const session = await instance.adapter.createSession(app.input);
      const output = events(await collect(session.startTurn(turn).outputs));
      assert.deepEqual(output.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution'
        ? [[event.payload.status, event.payload.summary]] : []), [['failed', error.error.message]]);
    } finally { await registry.dispose(); }
  }
});

test('native search truncation, partial directory results and canceled recordings warn on their own items', async (t) => {
  const cases = [
    [{ type: 'glob', args: { globPattern: '*.ts' }, result: { status: 'success', value: {
      files: ['one.ts'], totalFiles: 2, clientTruncated: true, ripgrepTruncated: false,
    } } }, 'Cursor truncated a native search result.'],
    [{ type: 'ls', args: { path: '.' }, result: { status: 'success', value: {
      directoryTreeRoot: { absPath: '/workspace', childrenDirs: [], childrenFiles: [],
        childrenWereProcessed: false, fullSubtreeExtensionCounts: {}, numFiles: 0 },
    } } }, 'Cursor reported a partial directory tree.'],
    [{ type: 'recordScreen', args: { mode: 'START_RECORDING' }, result: { status: 'success', value: {
      wasPriorRecordingCancelled: true,
    } } }, 'Cursor canceled a prior screen recording when it began this one.'],
  ] satisfies [ToolCall, string][];
  const app = await local(t, async (send) => {
    for (const [index, [toolCall]] of cases.entries()) {
      await send({ type: 'tool-call-completed', callId: `degraded-${index}`, modelCallId: 'model', toolCall });
    }
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  const completed = output.filter((event) => event.type === 'item.completed');
  const warnings = output.filter((event) => event.type === 'runtime.warning');
  assert.deepEqual(completed.map(({ payload }) => payload.status), ['completed', 'completed', 'completed']);
  assert.deepEqual(warnings.map(({ payload, providerRefs }) => [payload.message, providerRefs]),
    cases.map(([, message], index) => [message, completed[index]?.providerRefs]));
});

test('the installed SDK’s missing shell results never establish success and a prior exit preserves failure details', async (t) => {
  const app = await local(t, async (send) => {
    for (const [id, code] of [['denied', undefined], ['failed-child', 7], ['protobuf-exit', 8]] as const) {
      const shell = { callId: id, modelCallId: 'fixture', toolCall: { type: 'shell', args: { command: 'printf fixture' } } } as const;
      await send({ ...shell, type: 'tool-call-started' });
      if (code !== undefined) await send({ type: 'shell-output-delta', event: { case: 'exit', value: { code } } });
      // This is the public callback shape SDK 1.4.2 produces for permissionDenied.
      await send({ ...shell, type: 'tool-call-completed' });
    }
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  const results = output.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution'
    ? [[event.payload.status, event.payload.details?.exitCode]] : []);
  assert.deepEqual(results, [['failed', undefined], ['failed', 7], ['failed', 8]]);
});

for (const ordered of [false, true]) test(`known mirror failure dominates a positive callback (${ordered ? 'ordered' : 'direct'})`, async () => {
  const message = 'Native shell execution was denied.';
  const args = { command: 'printf fixture' };
  const rows = [
    { source: 'delta', payload: { type: 'tool-call-completed', callId: 'overlap', modelCallId: 'fixture',
      toolCall: { type: 'shell', args, result: { status: 'success', value: {
        exitCode: 0, signal: '', stdout: '', stderr: '', executionTime: 1,
      } } },
    } },
    { source: 'message', payload: { type: 'tool_call', call_id: 'overlap', name: 'shell', status: 'error',
      agent_id: compatibility.agentId, run_id: compatibility.result.id, args, result: { status: 'error', error: { message } },
    } },
  ] satisfies CursorSdkFixtureRow[];
  const sdk = createScriptedCursorSdk({ ...compatibility, rows, recordedStream: true }, { ordered });
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    assert.deepEqual(output.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution'
      ? [[event.payload.status, event.payload.summary, event.payload.details?.exitCode]] : []), [['failed', message, 0]]);
    assert.deepEqual(sdk.calls.wire, rows);
  } finally { await registry.dispose(); }
});
