// ------------------------------------------------------------------------------------------------
//                d56Rows.ts - Shell, root and Task rows and the replay the D56 tests share
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createScriptedCursorSdk, type CursorSdkFixtureRow } from '../../src/testing/index.js';
import { collect, events, fakeKey, sessionInput, turn } from '../support.js';
import { withCredentialRoute } from './credentialRoutes.js';
import { compatibility } from './recordings.js';

export const task = { callId: 'd56-task', modelCallId: 'd56-model' };
export const childId = 'd56-child';
export const args = { description: 'Inspect', prompt: 'Inspect' };
export const shell = { callId: 'd56-shell', modelCallId: task.modelCallId };
export const shellArgs = { command: 'printf fixture' };

export const root = (text: string): CursorSdkFixtureRow => ({ source: 'delta', payload: { type: 'text-delta', text } });
export const ended: CursorSdkFixtureRow = { source: 'delta', payload: { type: 'turn-ended' } };
export const shellStart: CursorSdkFixtureRow = { source: 'delta', payload: { ...shell, type: 'tool-call-started',
  toolCall: { type: 'shell', args: shellArgs } } };
export const stdout = (data: string): CursorSdkFixtureRow => ({ source: 'delta', payload: { type: 'shell-output-delta',
  event: { case: 'stdout', value: { data } } } });
export const shellFinal = (stdout: string, stderr = ''): CursorSdkFixtureRow => ({ source: 'delta', payload: { ...shell, type: 'tool-call-completed',
  toolCall: { type: 'shell', args: shellArgs, result: { status: 'success', value: { stdout, stderr, signal: '', executionTime: 1, exitCode: 0 } } },
} });
export const childText = (text: string): CursorSdkFixtureRow => ({ source: 'delta', payload: { ...task, type: 'tool-call-delta',
  taskUpdate: { type: 'text-delta', text } } });
export const childFinal = (...text: string[]): CursorSdkFixtureRow => ({ source: 'delta', payload: { ...task, type: 'tool-call-completed',
  toolCall: { type: 'task', args, result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified',
    agentId: childId, conversationSteps: text.map((text) => ({ assistantMessage: { text } })) } } },
} });
export const marker = (stepId: number): CursorSdkFixtureRow => ({ source: 'delta', payload: { ...task, type: 'tool-call-delta',
  taskUpdate: { type: 'step-completed', stepId, stepDurationMs: 0 } } });

export async function run(rows: CursorSdkFixtureRow[], secrets: string[] = [fakeKey], options: {
  result?: string; cancel?: boolean; small?: boolean; ordered?: boolean;
} = {}) {
  const sdk = createScriptedCursorSdk({ ...compatibility, rows, recordedStream: true, result: {
    id: compatibility.result.id, status: options.cancel ? 'cancelled' : 'finished',
    ...(options.result ? { result: options.result } : {}),
  } }, { ordered: options.ordered ?? true });
  const diagnostics: string[] = [];
  return withCredentialRoute('none', sdk, async ({ instance }) => {
    const session = await instance.adapter.createSession(sessionInput);
    const outputs = await collect(session.startTurn(turn).outputs);
    assert.deepEqual(sdk.calls.wire, rows);
    const output = events(outputs);
    const content = output.flatMap((event) => event.type === 'content.delta' ? [event.payload] : []);
    return { text: content.map(({ delta }) => delta).join(''), output, content, diagnostics, effects: sdk.calls.effects };
  }, { extraSecretValues: secrets, ...(options.small ? { limits: { maximumQueuedItems: 8 } } : {}),
    onDiagnostic({ reasonCode }) { diagnostics.push(reasonCode); },
  });
}

export const stderr = (data: string): CursorSdkFixtureRow => ({ source: 'delta', payload: { type: 'shell-output-delta',
  event: { case: 'stderr', value: { data } } } });
