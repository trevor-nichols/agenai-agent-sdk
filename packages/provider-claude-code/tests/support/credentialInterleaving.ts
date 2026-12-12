// ------------------------------------------------------------------------------------------------
//                credentialInterleaving.ts - One block's stream and snapshot, a key split across them (checklist 6)
// ------------------------------------------------------------------------------------------------
// Claude reports a content block through its stream deltas and through the `assistant` frame holding
// the block's whole text. Every shape below splits the planted value across both sources of one block;
// the planted differential (credentialRuns.ts) runs each shape against an ordinary value of the same length and a
// credential-free baseline: on every route in the exhaustive lane, and in the default lane on a share of each factor
// class's routes in turn, enough that every route runs (the factor classes partition the routes by what decides how their guard
// publishes a plant, tests/credentialReplay.test.ts, and the source matrix proves each route's path to the guard).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { factorClasses } from './credentialReplay.js';
import { runPlanted, type PlantedCase } from './credentialRuns.js';
import { producible, replayProgram } from './program.js';
import { REPLAY_SUITE_MS } from './replay.js';
import { CREDENTIAL, CREDENTIAL_ROUTES, ORDINARY, type CredentialRoute } from './routes.js';

type Frame = ClaudeCodeSdkFixture['events'][number];
type Native = Record<string, any>;
type NativeFrame = Frame & { message: Native };
type Source = readonly ['delta' | 'snapshot', string] | readonly ['stop' | 'message_stop' | 'crash'];

/** Each shape lists the block's sources in arrival order; `text` is the block's whole native text. */
const SHAPES: Readonly<Record<string, (text: string, cut: readonly [string, string, string, string]) => readonly Source[]>> = {
  'a snapshot ahead of the stream': (text, [head, k1]) => [['delta', `${head}${k1}`], ['snapshot', text], ['stop']],
  'the stream continuing after an equal snapshot': (text, [head, k1, k2, rest]) =>
    [['delta', `${head}${k1}`], ['snapshot', `${head}${k1}`], ['delta', `${k2}${rest}`], ['stop']],
  'the stream re-covering a snapshot and continuing': (text, [head, k1, k2, rest]) =>
    [['delta', `${head}${k1}`], ['snapshot', `${head}${k1}${k2.slice(0, 6)}`], ['delta', k2], ['delta', rest], ['snapshot', text], ['stop']],
  'deltas wholly inside an earlier snapshot, then beyond it': (text, [head, k1, k2, rest]) =>
    [['delta', head], ['snapshot', `${head}${k1}${k2}`], ['delta', k1], ['delta', k2], ['delta', rest], ['snapshot', text], ['stop']],
  'a final snapshot that disagrees with the streamed text': (_text, [head, k1, k2, rest]) =>
    [['delta', `${head}${k1}`], ['delta', `${k2}${rest}`], ['snapshot', `Revised: ${k1}${k2}${rest}`], ['stop']],
  'a delta that disagrees with text a snapshot already covered': (text, [head, k1, k2, rest]) => {
    const value = `${k1}${k2}${rest}`.replace(/ and done\.$/u, '');
    return [['delta', head], ['snapshot', text], ['delta', `#####${value}${value}`], ['stop']];
  },
  // D56: a held fragment shorter than half the value, completed by Claude's divergent final text.
  'a short held fragment a divergent final text completes': (_text, [head, k1, k2, rest]) =>
    [['delta', `${head}${k1.slice(0, 8)}`], ['snapshot', `Revised: ${k1}${k2}${rest}`], ['stop']],
  // D56: a stream cut by a crash while a fragment at least half the value is held.
  'a stream cut by a crash after a long held fragment': (_text, [head, k1, k2]) => [['delta', `${head}${k1}${k2}`], ['crash']],
  // Holds are per native value: the frame settles the stream's long held fragment, never continues it.
  'a long held fragment an extending frame continues with other text': (_text, [head, k1, k2]) =>
    [['delta', `${head}${k1}${k2}`], ['snapshot', `${head}${k1}${k2} and more.`], ['stop']],
  'deltas after the snapshot, ended by message_stop': (text, [head, k1, k2, rest]) =>
    [['delta', head], ['delta', k1], ['snapshot', `${head}${k1}`], ['delta', k2], ['delta', rest], ['message_stop']],
};

const THIRD = Math.ceil(CREDENTIAL.length / 3);
/** The prefix each D56 shape leaves pending, and its ordinary twin: the comparator reads both as the placeholder. */
const SHOWN: Readonly<Record<string, readonly [string, string]>> = {
  'a short held fragment a divergent final text completes': [CREDENTIAL.slice(0, 8), ORDINARY.slice(0, 8)],
  'a stream cut by a crash after a long held fragment': [CREDENTIAL.slice(0, 2 * THIRD), ORDINARY.slice(0, 2 * THIRD)],
  'a long held fragment an extending frame continues with other text': [CREDENTIAL.slice(0, 2 * THIRD), ORDINARY.slice(0, 2 * THIRD)],
};

/** structured-output's first text block rewritten as `shape`, with `value` planted at its end. */
function interleaved(base: ClaudeCodeSdkFixture, value: string, shape: string): ClaudeCodeSdkFixture {
  const events = base.events;
  const at = (test: (message: Native) => boolean, from = 0) => events.findIndex((event, index) => index >= from
    && event.kind === 'message' && test(event.message as never));
  const first = at((message) => message.type === 'stream_event' && message.event?.type === 'content_block_delta');
  const assistant = at((message) => message.type === 'assistant', first);
  const stop = at((message) => message.type === 'stream_event' && message.event?.type === 'content_block_stop', assistant);
  const delta = events[first]! as NativeFrame;
  const frame = events[assistant]! as NativeFrame;
  const head = `${frame.message.message.content[0].text as string} `;
  const third = Math.ceil(value.length / 3);
  const cut = [head, value.slice(0, third), value.slice(third, 2 * third), `${value.slice(2 * third)} and done.`] as const;
  let serial = 0;
  const uuid = () => `00000000-0000-4000-8000-0000000f${String(serial++).padStart(4, '0')}`;
  const frames = SHAPES[shape]!(cut.join(''), cut).map((source): Frame => {
    if (source[0] === 'snapshot') {
      const message = structuredClone(frame.message);
      message.message.content = [{ type: 'text', text: source[1] }];
      message.uuid = uuid();
      return { ...frame, message };
    }
    if (source[0] === 'delta') {
      const message = structuredClone(delta.message);
      message.event.delta = { type: 'text_delta', text: source[1] };
      message.uuid = uuid();
      return { ...delta, message };
    }
    if (source[0] === 'crash') return { kind: 'error', name: 'Error', message: 'Claude Code process terminated by signal SIGKILL' } as never;
    const message = structuredClone((events[stop]! as NativeFrame).message);
    if (source[0] === 'message_stop') message.event = { type: 'message_stop' };
    message.uuid = uuid();
    return { ...events[stop]!, message };
  });
  const crashed = SHAPES[shape]!(cut.join(''), cut).some((source) => source[0] === 'crash');
  return { ...base, events: [...events.slice(0, first), ...frames, ...(crashed ? [] : events.slice(stop + 1))] };
}

/** The shapes, in the order the default lane takes each factor class's routes across them. */
export const interleavingShapes = Object.keys(SHAPES);
const shapes = interleavingShapes;

/** Each shape's routes in `lane`: every route, or each class's routes in turn, as many per shape as cover the class. */
export function interleavingRoutes(lane: 'default' | 'exhaustive'): ReadonlyMap<string, readonly CredentialRoute[]> {
  if (lane === 'exhaustive') return new Map(shapes.map((shape) => [shape, CREDENTIAL_ROUTES]));
  const members = factorClasses.map((routes) => routes.filter((route) => CREDENTIAL_ROUTES.includes(route)));
  return new Map(shapes.map((shape, index) => [shape, members.flatMap((routes) => {
    const share = Math.ceil(routes.length / shapes.length);
    return Array.from({ length: share }, (_, at) => routes[(index * share + at) % routes.length]!);
  })]));
}

/** The interleavings of `lane`, one test. */
export function interleavingTest(lane: 'default' | 'exhaustive', title: string): void {
  test(title, { timeout: REPLAY_SUITE_MS }, async () => {
    const base = producible(loadClaudeCodeFixture('structured-output'));
    const routes = interleavingRoutes(lane);
    const cases: PlantedCase[] = shapes.flatMap((shape) => routes.get(shape)!.map((route) => ({
      label: `structured-output ${shape} [${route.name}]`, route, baseline: shape, cell: { shape },
      fixture: (value: string) => interleaved(base, value, shape),
      ...(SHOWN[shape] ? { prefixes: SHOWN[shape] } : {}),
    })));
    const programs = new Map(shapes.map((shape) => [shape, replayProgram(interleaved(base, ORDINARY, shape))]));
    const failures = await runPlanted(cases, (entry) => programs.get(entry.baseline)!);
    for (const failure of failures) process.stdout.write(`CREDENTIAL FAILURE ${failure}\n`);
    assert.deepEqual(new Set(cases.map((entry) => entry.route)), new Set(CREDENTIAL_ROUTES), 'every route runs');
    if (lane === 'exhaustive') assert.equal(cases.length, shapes.length * CREDENTIAL_ROUTES.length);
    assert.deepEqual(failures, []);
  });
}
