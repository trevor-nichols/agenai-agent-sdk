// ------------------------------------------------------------------------------------------------
//                mapperToleranceMatrix.test.ts - Every position of Codex's traffic, changed as a newer Codex could, at parity with the recording - Dependencies: matrixCases, mapperParity
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexRecordedTurn } from '../src/testing/index.js';
import { UNKNOWN_MARKER } from './support/mapperMatrix.js';
import { CONTINUATION, chooseOption, playMatrixCase } from './support/mapperMatrixRun.js';
import { baselineOf, ended, parityViolations, type Baseline } from './support/mapperParity.js';
import { answerCases, matrixCases, type MatrixCase } from './support/matrixCases.js';
import { withMatrixInstance, type MatrixInstance } from './support/matrixInstance.js';
import { PLANTING_TURNS } from './support/plantedTurns.js';

const RECORDINGS = Object.keys(PLANTING_TURNS);
const CASES = matrixCases(PLANTING_TURNS);
const CHOICES = 8;
const CONTINUE = 'matrix continuation';
/** No recording answers this prompt, so Codex refuses its turn with an error answer; the runtime retires a session after that, so it comes last. */
const REFUSED = 'matrix refused turn';

const replayPrompt = (recording: string, choice: number, refused: boolean, again: boolean) =>
  `${again ? 'again' : 'baseline'} ${refused ? 'refused ' : ''}${recording} ${choice}`;
const casePrompt = (index: number, matrixCase: MatrixCase) => `case ${index}: ${matrixCase.name}`;
const promptsOf = (first: string, refused: boolean) => refused ? [first, CONTINUE, REFUSED] : [first, CONTINUE];

/** The recorded replay answering as case `index` does: the index rotates over the approval's options, so always taking the first fails. */
function baselineFor(known: ReadonlyMap<string, Baseline>, matrixCase: MatrixCase, index: number): Baseline {
  const options = known.get(`${matrixCase.recording} 0 false`)!.run.turns[0]!.requests
    .map((request) => request.requestKind === 'approval' ? request.options.length : 1)[0] ?? 1;
  assert.ok(options <= CHOICES, `${matrixCase.recording} offers more options than the recorded replays answer`);
  return known.get(`${matrixCase.recording} ${index % options} ${matrixCase.refused === true}`)!;
}

async function inBatches<T, R>(items: readonly T[], size: number, run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += size) {
    results.push(...await Promise.all(items.slice(start, start + size).map((item, offset) => run(item, start + offset))));
  }
  return results;
}

async function baselines(codex: MatrixInstance): Promise<Map<string, Baseline>> {
  const replays = RECORDINGS.flatMap((recording) => [false, true].flatMap((refused) =>
    Array.from({ length: CHOICES }, (_, choice) => ({ recording, choice, refused }))));
  return new Map(await inBatches(replays, 32, async ({ recording, choice, refused }) => {
    const [run, again] = await Promise.all([false, true].map((repeat) =>
      playMatrixCase(codex, promptsOf(replayPrompt(recording, choice, refused, repeat), refused), chooseOption(choice))));
    assert.deepEqual(run!.turns.map(ended), refused ? [true, true, false] : [true, true], `${recording} ${choice} did not play as recorded`);
    assert.deepEqual(again!.writes, run!.writes);
    // Two replays of one recording write the same bytes, so a case that writes them changed nothing on the wire.
    assert.equal(again!.wire, run!.wire, `${recording} ${choice} replays wrote different bytes`);
    return [`${recording} ${choice} ${refused}`, baselineOf(run!, again!)] as const;
  }));
}

/** Each answer Codex gave the provider in the recorded replays, changed at each envelope position. */
function answersOf(known: ReadonlyMap<string, Baseline>): MatrixCase[] {
  return RECORDINGS.flatMap((recording) => [false, true].flatMap((refused) => {
    const run = known.get(`${recording} 0 ${refused}`)!.run;
    const methods = new Map(run.writes.flatMap((write) => {
      const sent = JSON.parse(write) as { id?: unknown; method?: unknown };
      return sent.id !== undefined && typeof sent.method === 'string' ? [[String(sent.id), sent.method] as const] : [];
    }));
    return answerCases(recording, PLANTING_TURNS[recording]!, run.received, methods, refused);
  }));
}

test('every position of Codex\'s traffic, changed as a newer Codex could, publishes and writes what the recorded replay does, keeps the connection and every approval option, and reports each new kind once without content', { timeout: 600_000 }, async (t) => {
  const turnsByPrompt: Record<string, CodexRecordedTurn> = {
    [CONTINUE]: CONTINUATION,
    ...Object.fromEntries(RECORDINGS.flatMap((recording) => Array.from({ length: CHOICES }, (_, choice) => [false, true].flatMap((refused) =>
      [false, true].map((again) => [replayPrompt(recording, choice, refused, again), PLANTING_TURNS[recording]!]))).flat())),
    ...Object.fromEntries(CASES.map((matrixCase, index) => [casePrompt(index, matrixCase), matrixCase.turn])),
  };
  const started = Date.now();
  const { found, answers } = await withMatrixInstance(turnsByPrompt, async (codex) => {
    const known = await baselines(codex);
    const answers = answersOf(known);
    const play = async (matrixCase: MatrixCase, index: number) => {
      const prompt = casePrompt(index, matrixCase);
      const changed = await playMatrixCase(codex, promptsOf(prompt, matrixCase.refused === true), chooseOption(index));
      const baseline = baselineFor(known, matrixCase, index);
      const unsent = changed.wire === baseline.run.wire ? ['the change never reached the wire: Codex wrote the recorded bytes'] : [];
      return [...unsent, ...parityViolations(matrixCase, baseline, changed)].map((violation) => `${matrixCase.name}: ${violation}`);
    };
    const results = await inBatches(CASES, 64, play);
    for (const [offset, matrixCase] of answers.entries()) {
      turnsByPrompt[casePrompt(CASES.length + offset, matrixCase)] = matrixCase.turn;
      codex.frameSessions(matrixCase.answer!.framing);
      try {
        results.push(await play(matrixCase, CASES.length + offset));
      } finally {
        codex.frameSessions(undefined);
      }
    }
    const ignored = codex.callbacks.filter((callback) => (callback as { reasonCode?: unknown }).reasonCode === 'codex_app_server_message_ignored');
    const unknownKinds = CASES.filter((matrixCase) => matrixCase.kind === 'unknown notification' || matrixCase.kind === 'unknown request').length;
    // Each session runs its own Codex, which reports the kinds it ignored once, and never what they carried.
    const reports = ignored.length === unknownKinds ? [] : [`${ignored.length} reports of ignored kinds for ${unknownKinds} sessions`];
    const content = ignored.filter((report) => JSON.stringify(report).includes(UNKNOWN_MARKER)).map((report) => `reported ${JSON.stringify(report)}`);
    return { found: [...results.flat(), ...reports, ...content], answers };
  });
  const all = [...CASES, ...answers];
  const recordings = Object.fromEntries(Object.entries(Object.groupBy(all, ({ recording }) => recording))
    .map(([recording, cases]) => [recording, cases!.length]));
  assert.deepEqual(recordings, {
    'native-subagent-turn': 179, 'file-change-turn': 266, 'runtime-events approval': 100, 'runtime-events question': 32,
  });
  const byKind = Object.entries(Object.groupBy(all, (matrixCase) => matrixCase.kind)).map(([kind, cases]) => `${kind} ${cases!.length}`);
  t.diagnostic(`${all.length} cases in ${Math.round((Date.now() - started) / 1_000)} s: ${byKind.join(', ')}`);
  assert.deepEqual(found, []);
});
