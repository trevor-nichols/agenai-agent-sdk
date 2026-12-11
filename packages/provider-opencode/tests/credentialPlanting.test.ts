// ------------------------------------------------------------------------------------------------
//                credentialPlanting.test.ts - A planted credential changes nothing but itself, on every route, through the public driver (D32)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderSession } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import * as tolerance from '../src/node/tolerance.js';
import { OPENCODE_RECORDINGS, readOpenCodeRecording, type OpenCodeRecording } from '../src/testing/index.js';
import { readOutputs, Unordered, type ReplayRecord } from './support/differential.js';
import { DRIVES, type DriveRecord, type OpenSession } from './support/drives.js';
import { openCodeSelectedConfiguration } from './support/harness.js';
import { fieldRecordingPolicy, VOCABULARY_KEYS } from './support/planting.js';
import { createPlanter, LOCATIONS, plantRecording, turnedPositions, type LocationTurn, type PlantedPositions } from './support/plantingRecording.js';
import { captured, comparePlanted, KEPT, PASSES, PLANTING_SILENCE_MS, replayRoutes, withoutEvents, writesOf, type PlantingPass,
  type PlantingRun } from './support/plantingReplay.js';
import { openRoute, ROUTES, type PlantingRoute } from './support/plantingRoutes.js';
import { publishedView } from './support/publishedView.js';

type Coverage = Readonly<{ positions: PlantedPositions; streams: number; ends: readonly string[] }>;

/**
 * What each recording's replay covers, by name: the strings planted at their start, middle and end in each pass on the
 * first turn of locations (each later turn moves every string one location on), the streamed parts that carry the value
 * whole and cut at their start, middle and end, how its drive ends (each turn's outcome, then what its answers,
 * interrupts and operations returned), and how many pass, location turn and route cases it compares. Compaction runs as
 * an operation, which has no turn.
 */
const COVERAGE: Readonly<Record<OpenCodeRecording, Readonly<{ text: PlantedPositions; all: PlantedPositions; streams: number;
  ends: readonly string[]; cases: number }>>> = {
  compaction: { text: [106, 83, 75], all: [107, 85, 77], streams: 1, ends: ['operation completed'], cases: 42 },
  'execution-failures': { text: [9, 6, 7], all: [14, 10, 7], streams: 0, ends: ['turn failed', 'turn failed'], cases: 42 },
  'image-and-skill': { text: [51, 32, 46], all: [70, 40, 46], streams: 2, ends: ['turn completed', 'turn completed'], cases: 42 },
  'model-variant': { text: [19, 20, 21], all: [32, 24, 24], streams: 2, ends: ['turn completed', 'turn completed'], cases: 42 },
  'native-turn': { text: [69, 125, 94], all: [91, 138, 103], streams: 4,
    ends: ['turn completed', 'answer delivered', 'answer delivered', 'answer delivered'], cases: 42 },
  'nested-subagents-interrupt': { text: [120, 123, 93], all: [145, 138, 114], streams: 2,
    ends: ['turn canceled', 'answer delivered', 'answer delivered', 'interrupt completed'], cases: 42 },
  'plan-agent': { text: [26, 34, 41], all: [33, 45, 41], streams: 1, ends: ['turn completed'], cases: 42 },
  'todos-mcp-question-subagent': { text: [138, 183, 120], all: [224, 208, 128], streams: 2, ends: ['turn completed', 'answer delivered', 'answer delivered'],
    cases: 42 },
};

async function replayRecording(name: OpenCodeRecording, pass: PlantingPass, turn: LocationTurn, route: PlantingRoute,
  run: PlantingRun): Promise<ReplayRecord & { coverage: Coverage }> {
  const recording = fieldRecordingPolicy();
  const diagnostics: ProviderDiagnostic[] = [];
  const errors: unknown[] = [];
  const planter = createPlanter(run.planted, turn);
  const { events, streams } = plantRecording(readOpenCodeRecording(name), pass.skip, planter, KEPT);
  // Keep the interrupt unsettled long enough that every replay sees it settle, whatever its credential's output holds take.
  const settling = name === 'nested-subagents-interrupt' ? { interruptSettleMs: 1_000 } : {};
  const harness = await openRoute(route, run.key, { events: [events], planted: run.planted, ...settling },
    { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), ...(pass.policy ? { displayPolicy: recording.policy } : {}),
      limits: { eventSilenceMs: PLANTING_SILENCE_MS, serverStartTimeoutMs: 10_000 } });
  try {
    const record: DriveRecord = { outputs: [], results: [] };
    let opened: AgentProviderSession | undefined;
    const open: OpenSession = async (selections = []) => (opened = await harness.createSession(openCodeSelectedConfiguration(selections)));
    const session = await captured(errors, () => DRIVES[name](open, record)) ?? opened;
    const view = session ? withoutEvents(await publishedView(session, record.outputs, { errors })) : null;
    const ends = [...record.outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed'
      ? [`turn ${output.event.payload.outcome}`] : []), ...record.results];
    return { public: { outputs: readOutputs(record.outputs), results: new Unordered(record.results), view, errors, inputs: recording.inputs(),
      diagnostics: new Unordered(diagnostics) }, writes: writesOf(harness), roots: harness.roots, coverage: { positions: planter.positions(), streams, ends } };
  } finally {
    await harness.dispose();
  }
}

// A planted value there takes another path than OpenCode's, and a planted echo of the provider's own reply (`reply`)
// leaves its receipt to whether OpenCode's answer or its event arrives first.
test('the text pass leaves every value the provider branches on or matches as its own: each vocabulary\'s key and the reply OpenCode echoes', () => {
  const keys = Object.values(tolerance).flatMap((value) => (value !== null && typeof value === 'object' && 'position' in value && 'knows' in value
    ? [String(value.position).split(/[:.]/u).at(-1)!.replace('[]', '')] : []));
  assert.ok(keys.length > 10);
  assert.deepEqual([...new Set([...keys, 'reply'])].filter((key) => !VOCABULARY_KEYS.has(key)), []);
});

for (const name of OPENCODE_RECORDINGS) {
  test(`${name}, with a credential planted at the start, middle and end of every string field and streamed whole and cut at its start, middle `
    + 'and end, publishes and writes what an ordinary value does, and what no credential does, on every route', { timeout: 900_000 }, async () => {
    const expected = COVERAGE[name];
    let cases = 0;
    for (const pass of PASSES) {
      for (const turn of [0, 1, 2] as const) {
        const replays = await replayRoutes((route, run) => replayRecording(name, pass, turn, route, run));
        for (const [route, replay] of replays) {
          const label = `${name}, ${pass.name}, location turn ${turn} of ${LOCATIONS.length}, ${route}`;
          assert.deepEqual({ ...replay.credential.coverage, errors: replay.credential.public.errors },
            { positions: turnedPositions(expected[pass.id], turn), streams: expected.streams, ends: expected.ends, errors: [] }, label);
          comparePlanted(label, replay);
          cases += 1;
        }
      }
    }
    assert.equal(cases, expected.cases, `${name}: every pass and location turn crossed with every route (${ROUTES.join(', ')})`);
  });
}
