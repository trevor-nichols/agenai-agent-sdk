// ------------------------------------------------------------------------------------------------
//                credentialPlantingLateShort.test.ts - The credential differential for short values learned mid-turn (D32, D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { readOutputs, Unordered, type ReplayRecord } from './support/differential.js';
import { answerRequest } from './support/drives.js';
import { OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { fieldRecordingPolicy } from './support/planting.js';
import { captured, comparePlanted, plantingRuns, PLANTING_SILENCE_MS, replayRoutes, writesOf, type PlantedValues, type PlantingRun } from './support/plantingReplay.js';
import { openRoute, type PlantingRoute } from './support/plantingRoutes.js';

const ROOT = OPENCODE_TEST_SESSION;
const CHILD = 'ses_late_short_planted';
const part = { sessionID: ROOT, assistantMessageID: 'msg_late_short_planted', ordinal: 0 };

/** Credentials shorter than the placeholder and longer, each with an ordinary value and an unechoed key of its length. */
const SETS: readonly PlantedValues[] = [
  { credential: 'q7Kp2Z4m', ordinary: 'w3Hn8M1t', unechoed: 'x9Lc4V6y' },
  { credential: 'q7Kp2Zr5T', ordinary: 'w3Hn8Mb6Y', unechoed: 'x9Lc4Vd1U' },
  { credential: 'q7Kp2Zr5Tg8J', ordinary: 'w3Hn8Mb6Yf2N', unechoed: 'x9Lc4Vd1Us3P' },
];

/** OpenCode's turn after the late route names the variable: `value` streamed split, ended, in a command, a subagent's title, a notice and a todo. */
function events(value: string): readonly OpenCodeRecordedEvent[] {
  const call = (id: string, name: string, input: Readonly<Record<string, unknown>>, metadata: Readonly<Record<string, unknown>> = {}): OpenCodeRecordedEvent[] => [
    { event: { type: 'session.tool.input.started', data: { sessionID: ROOT, id, assistantMessageID: `msg_${id}`, name } } },
    { event: { type: 'session.tool.called', data: { sessionID: ROOT, id, assistantMessageID: `msg_${id}`, input, executed: true } } },
    { event: { type: 'session.tool.success', data: { sessionID: ROOT, id, assistantMessageID: `msg_${id}`, content: [{ type: 'text', text: `ran ${value}` }],
      metadata, executed: true } } }];
  const half = Math.ceil(value.length / 2);
  return openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: part } },
    { event: { type: 'session.text.delta', data: { ...part, delta: `Use ${value.slice(0, half)}` } } },
    { event: { type: 'session.text.delta', data: { ...part, delta: `${value.slice(half)} now.` } } },
    { event: { type: 'session.text.ended', data: { ...part, text: `Use ${value} now.` } } },
    ...call('call_late_short_shell', 'bash', { command: `echo ${value}` }),
    ...call('call_late_short_todo', 'todowrite', { todos: [] }, { todos: [{ content: `Rotate ${value}`, status: 'pending' }] }),
    { event: { type: 'session.created', data: { sessionID: CHILD, parentID: ROOT, title: `Find ${value}` } } },
    { event: { type: 'tui.toast.show', data: { variant: 'warning', title: 'Saw', message: `Saw ${value}` } } },
  ]);
}

async function replay(policy: boolean, route: PlantingRoute, run: PlantingRun): Promise<ReplayRecord & { ends: readonly string[] }> {
  const recording = fieldRecordingPolicy();
  const diagnostics: ProviderDiagnostic[] = [];
  const errors: unknown[] = [];
  const harness = await openRoute(route, run.key, { events: [events(run.planted)] }, { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    ...(policy ? { displayPolicy: recording.policy } : {}), limits: { eventSilenceMs: PLANTING_SILENCE_MS, serverStartTimeoutMs: 10_000 } });
  const outputs: AgentProviderOutput[] = [];
  const session = await captured(errors, () => harness.createSession());
  if (session) {
    await captured(errors, async () => {
      const execution = session.startTurn(openCodeTurn('Work'));
      for await (const output of execution.outputs) {
        outputs.push(output);
        if (output.kind === 'event' && output.event.type === 'request.opened') {
          await execution.resolveRequest({ resolution: answerRequest(output.event.payload.request) }).catch(() => undefined);
        }
      }
    });
  }
  const writes = writesOf(harness);
  await captured(errors, () => harness.dispose());
  const ends = [...outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed' ? [`turn ${output.event.payload.outcome}`] : []),
    ...errors.map((error) => (error instanceof Error ? error.name : String(error)))];
  return { public: { outputs: readOutputs(outputs), errors, inputs: recording.inputs(), diagnostics: new Unordered(diagnostics) }, writes, roots: harness.roots, ends };
}

for (const values of SETS) {
  test(`a ${values.credential.length}-character credential learned mid-turn publishes and writes what an ordinary value does, and what no credential does,`
    + ' with and without a display policy', { timeout: 300_000 }, async () => {
    let cases = 0;
    for (const policy of [true, false]) {
      const replays = await replayRoutes((route, run) => replay(policy, route, run), ['late_midturn'], undefined, plantingRuns(values));
      for (const [route, planted] of replays) {
        const label = `${values.credential.length} characters, ${policy ? 'with' : 'without'} a display policy, ${route}`;
        assert.deepEqual([planted.credential.ends, planted.ordinary.ends], [['turn completed'], ['turn completed']], label);
        comparePlanted(label, planted, { values });
        cases += 1;
      }
    }
    assert.equal(cases, 2);
  });
}
