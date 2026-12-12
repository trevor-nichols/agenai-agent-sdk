// ------------------------------------------------------------------------------------------------
//                publicationEdges.ts - Shell, Task and root text rows for the publication edge tests
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createScriptedCursorSdk, type CursorFixture, type CursorSdkFixtureRow } from '../../src/testing/index.js';
import { collect, events, sessionInput, turn } from '../support.js';
import { routes, withCredentialRoute } from './credentialRoutes.js';
import { replay } from './credentialReplay.js';
import { compatibility } from './recordings.js';

export const shell = { callId: 'sh', modelCallId: 'model' };
export const args = { command: 'printf fixture' };
export const start = { source: 'delta', payload: { ...shell, type: 'tool-call-started', toolCall: { type: 'shell', args } } } satisfies CursorSdkFixtureRow;
export const delta = (channel: 'stdout' | 'stderr', data: string): CursorSdkFixtureRow => ({
  source: 'delta', payload: { type: 'shell-output-delta', event: { case: channel, value: { data } } },
});
export function snapshot(stdout: string, status = 'running'): CursorFixture['rows'][number] {
  const row = { source: 'message', payload: { type: 'tool_call', agent_id: compatibility.agentId, run_id: compatibility.result.id,
    call_id: shell.callId, name: 'shell', status: 'running', args,
    result: { status: 'success', value: { stdout, stderr: '', exitCode: 0, signal: '', executionTime: 1 } },
  } } satisfies CursorSdkFixtureRow;
  return status === row.payload.status ? row : { ...row, payload: { ...row.payload, status } };
}
export function end(stdout: string, stderr: string): CursorSdkFixtureRow {
  return { source: 'delta', payload: { ...shell, type: 'tool-call-completed',
    toolCall: { type: 'shell', args, result: { status: 'success', value: { stdout, stderr, exitCode: 0, signal: '', executionTime: 1 } } } } };
}
export const content = (result: Awaited<ReturnType<typeof replay>>, kind: 'command_output' | 'assistant_text') =>
  result.observed.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === kind ? [event.payload.delta] : []).join('');

export const shortAuthorization = { fixture: { url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer abc123' } } };

export const finalKinds = ['shell', 'Task', 'root text'] as const;
export type FinalKind = typeof finalKinds[number];
export const revised = { callId: 'final-child', modelCallId: 'final-model' };
export const revisedArgs = { description: 'Inspect', prompt: 'Inspect', agentId: 'native-final-child' };

export async function finalText(kind: FinalKind, holding: string, revision: string, ordered: boolean,
  route: typeof routes[number] | 'none', options: Parameters<typeof withCredentialRoute>[3] = {}) {
  const rows: CursorSdkFixtureRow[] = kind === 'shell' ? [start, delta('stdout', holding), end(revision, '')] : kind === 'Task'
    ? [
      { source: 'delta', payload: { ...revised, type: 'tool-call-started', toolCall: { type: 'task', args: revisedArgs } } },
      { source: 'delta', payload: { ...revised, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: holding } } },
      { source: 'delta', payload: { ...revised, type: 'tool-call-completed', toolCall: {
        type: 'task', args: revisedArgs, result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified',
          conversationSteps: [{ assistantMessage: { text: revision } }],
        } },
      } } },
    ]
    : [{ source: 'delta', payload: { type: 'text-delta', text: holding } }, { source: 'delta', payload: { type: 'turn-ended' } }];
  const result = { id: compatibility.result.id, status: 'finished' as const, ...(kind === 'root text' ? { result: revision } : {}) };
  const sdk = createScriptedCursorSdk({ ...compatibility, rows, result }, { ordered });
  const seen: string[] = [];
  const streamKind = kind === 'shell' ? 'command_output' : 'assistant_text';
  const field = kind === 'Task' ? 'task.progress' : streamKind;
  return withCredentialRoute(route, sdk, async ({ instance }) => {
    const session = await instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    assert.equal(output.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
    const text = output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === streamKind
      ? [event.payload.delta] : []).join('');
    assert.deepEqual(sdk.calls.wire, rows);
    assert.equal(seen.join(''), text);
    return { text, send: sdk.calls.send, effects: sdk.calls.effects };
  }, { ...options, displayPolicy(value, context) { if (context.field === field) seen.push(value); return value; } });
}

export function splitNativeValues(kind: FinalKind, first: string, second: string): CursorSdkFixtureRow[] {
  if (kind === 'shell') return [start, delta('stdout', first), delta('stderr', second), end(first, second)];
  if (kind === 'Task') return [{
    source: 'delta', payload: { ...revised, type: 'tool-call-completed', toolCall: {
      type: 'task', args: revisedArgs, result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified',
        conversationSteps: [{ assistantMessage: { text: first } }, { assistantMessage: { text: second } }],
      } },
    } },
  }];
  return [
    { source: 'delta', payload: { type: 'text-delta', text: first } },
    { source: 'delta', payload: { type: 'turn-ended' } },
    { source: 'delta', payload: { type: 'text-delta', text: second } },
  ];
}
