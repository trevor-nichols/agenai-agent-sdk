import { loadCursorFixture, type CursorFixture, type CursorSdkFixtureRow } from '../../src/testing/index.js';

export const fixture = await loadCursorFixture();
export const compatibility = await loadCursorFixture('compatibility');
const compatibilityRows = [
  { source: 'message', payload: { type: 'tool_call', agent_id: 'agent-fixture', run_id: 'run-compat', call_id: 'shell-only',
    name: 'shell', status: 'completed', args: { command: 'printf distinct', workingDirectory: '/workspace' },
    result: { status: 'success', value: { exitCode: 0, signal: '', stdout: 'distinct\n', stderr: '', executionTime: 47 } },
  } },
  { source: 'message', payload: { type: 'assistant', agent_id: 'agent-fixture', run_id: 'run-compat',
    message: { role: 'assistant', content: [{ type: 'text', text: 'stream-only text' }] },
  } },
] satisfies CursorSdkFixtureRow[];
// 1.5's shell output shapes after a command's result: the result and its stream mirror, then
// chunks by call ID that restart inside it, repeat its tail, duplicate stderr or diverge.
const shellCall = { callId: 'shell-after-result', modelCallId: 'model-shell' };
const shellTool = { type: 'shell', args: { command: 'printf shell-shapes' } };
const shellResult = { status: 'success', value: { exitCode: 0, signal: '', stdout: 'head-part middle tail\n', stderr: 'warned\n', executionTime: 3 } };
const shellChunk = (stream: string, content: string) =>
  ({ source: 'delta', payload: { type: 'shell-tool-call-delta', ...shellCall, stream, content } }) as unknown as CursorSdkFixtureRow;
export const shellShapes: CursorFixture = { ...compatibility, origin: 'synthetic 1.5 shell output after its result', rows: [
  { source: 'delta', payload: { type: 'tool-call-started', ...shellCall, toolCall: shellTool } },
  { source: 'delta', payload: { type: 'shell-output-delta', event: { case: 'stdout', value: { data: 'head-' } } } },
  shellChunk('stdout', 'head-part '),
  { source: 'delta', payload: { type: 'tool-call-completed', ...shellCall, toolCall: { ...shellTool, result: shellResult } } },
  { source: 'message', payload: { type: 'tool_call', agent_id: compatibility.agentId, run_id: compatibility.result.id,
    call_id: shellCall.callId, name: 'shell', status: 'completed', args: shellTool.args, result: shellResult } },
  shellChunk('stdout', 'part middle tail\n'),
  shellChunk('stdout', 'tail\n'),
  shellChunk('stderr', 'warned\n'),
  shellChunk('stdout', ' after'),
  { source: 'delta', payload: { type: 'text-delta', text: 'done' } },
] as CursorSdkFixtureRow[] };

export const recordings: CursorFixture[] = [
  fixture,
  await loadCursorFixture('plan'),
  await loadCursorFixture('mcp'),
  await loadCursorFixture('steer'),
  await loadCursorFixture('cancel'),
  await loadCursorFixture('nested'),
  await loadCursorFixture('summary'),
  compatibility,
  { ...compatibility, origin: 'synthetic SDK stream-only fallback', rows: compatibilityRows,
    result: { id: 'run-compat', status: 'finished', result: 'stream-only text' } },
  { ...compatibility, origin: 'synthetic native wait failure', rows: [],
    result: { id: 'run-error', status: 'error', error: { code: 'fixture_error', message: 'Native fixture failure' } } },
];
