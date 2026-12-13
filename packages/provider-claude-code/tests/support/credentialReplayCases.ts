// ------------------------------------------------------------------------------------------------
//                credentialReplayCases.ts - The planted cases of one recording, in either lane (checklist 6, EP-20261201-001 D15)
// ------------------------------------------------------------------------------------------------
// The exhaustive lane plants, per recording, every string and content-key position at every location for every route
// class, both partial pieces at every position, every route x location x split on the stream text, every route x location
// on the first content key, and the key split across messages. The default lane keeps the partial pieces and the message
// splits; it takes the stream and key cells once per factor class, the class's routes taken in turn across cells and
// recordings; and it plants each position at every location once, the route classes taken in turn, and every cell the
// exhaustive lane plants with a distinct route (one outside its route class's largest factor class: a short plant, or a
// scheme token), so every pair of position and location, of position and class, and of class and location still runs (each
// recording asserts it, and a recording with fewer positions than locations plants its whole sweep). What waits for the
// exhaustive lane is the three-way cross of position, location and route class for the common reading's routes: a field's
// boundaries at a placement beside a second protected value. These reductions rest on two proofs: the route classes
// partition the routes by the values their guard protects, and the factor classes split them further by what decides how
// a plant's fragments are held and released (its half-value threshold and the floor, a scheme token's bounds,
// the text around it and a second protected value; tests/credentialReplay.test.ts); and each route's path to the guard is
// proven by the source matrix (tests/credentialSourceMatrix*.test.ts). So within a factor class a cell reaches
// publication the same way on every route, and every route still recurs in the default lane.

import type { ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import type { PlantedCase } from './credentialRuns.js';
import { messageSplitAnchor, plantStream, positions, splitAcrossMessages, streamIndex } from './plant.js';
import { replayProgram, type ReplayProgram } from './program.js';
import { credentialOf, LOCATIONS, SPLITS, type CredentialRoute } from './routes.js';
import { schemaContainers } from './schemaLiterals.js';

export type ReplayLane = 'default' | 'exhaustive';

const containers = schemaContainers();
const half = (value: string) => Math.ceil(value.length / 2);
const PARTIALS = [
  { name: 'ending inside the key', location: 'end', piece: (value: string) => value.slice(0, half(value)) },
  { name: 'starting inside the key', location: 'start', piece: (value: string) => value.slice(value.length - half(value)) },
] as const;
/** The stream text's cells: each location, in one, two or three delta frames. */
export const STREAM_CELLS = LOCATIONS.flatMap((location) => SPLITS.map((split) => ({ location, split })));
export const SPLIT_CASES = 4;
/**
 * Splits across messages: the second piece reaches half, both are long, the first reaches half (10, 20, 21 and 31 for the key).
 * No piece is shorter than three characters, which would match ordinary text in the comparison.
 */
const messageSplits = (value: string) => [Math.min(10, value.length - 3), half(value) - 1, half(value), value.length - Math.min(10, value.length - 3)];

/** In the default lane, the routes a recording's `cells` cells take: one per route class each, the class's routes in turn. */
export function rotatedRoutes(classes: readonly (readonly CredentialRoute[])[], order: number, cells: number): readonly (readonly CredentialRoute[])[] {
  return Array.from({ length: cells }, (_, cell) => classes.map((members) => members[(order * cells + cell) % members.length]!));
}

/** The route of a class that position `index` takes at the location at `offset`: the class's routes in turn. */
export const sweepRoute = (members: readonly CredentialRoute[], index: number, offset: number) => members[(index * LOCATIONS.length + offset) % members.length]!;

/** The routes outside the largest factor class within their route class: the ones its common reading does not stand for. */
export function distinctRoutes(classes: readonly (readonly CredentialRoute[])[], factors: readonly (readonly CredentialRoute[])[]): ReadonlySet<CredentialRoute> {
  return new Set(classes.flatMap((members) => {
    const common = factors.filter((factor) => factor.some((route) => members.includes(route)))
      .reduce((largest, factor) => (factor.length > largest.length ? factor : largest));
    return members.filter((route) => !common.includes(route));
  }));
}

/**
 * Whether the default lane plants position `index` (of `positions`) at the location at `offset` in route class `member`, whose
 * route there is `route`: once per location, the classes taken in turn, and wherever a distinct route is planted; a recording with
 * fewer positions than locations plants its whole sweep, so its every class meets every location.
 */
export function sweptByDefault(index: number, offset: number, member: number, positions: number, classes: number, distinct: boolean): boolean {
  return positions < LOCATIONS.length || member === (index + offset) % classes || distinct;
}

export interface RecordingCases {
  readonly strings: number;
  readonly keys: number;
  readonly sweep: readonly PlantedCase[];
  readonly stream: readonly PlantedCase[];
  readonly keyed: readonly PlantedCase[];
  readonly messages: readonly PlantedCase[];
  readonly anchor: number;
}

/** Every planted case of recording `name` (at `order` in the recording list) in `lane`. */
export function recordingCases(name: string, order: number, fixture: ClaudeCodeSdkFixture, program: ReplayProgram, lane: ReplayLane,
  routes: readonly CredentialRoute[], classes: readonly (readonly CredentialRoute[])[], factors: readonly (readonly CredentialRoute[])[]): RecordingCases {
  const strings = positions(fixture, containers, false);
  const keys = positions(fixture, containers, true);
  const distinct = distinctRoutes(classes, factors);
  const sweep: PlantedCase[] = [...strings, ...keys].flatMap((position, index) => [
    ...LOCATIONS.flatMap((location, offset) => classes.flatMap((members, member) => {
      const route = sweepRoute(members, index, offset);
      if (lane === 'default' && !sweptByDefault(index, offset, member, strings.length + keys.length, classes.length, distinct.has(route))) return [];
      return [{ label: `${name} ${position.label} at ${location} [${route.name}]`, route, baseline: `${position.label}@${location}`,
        fixture: (value: string) => position.plant(value, location), recording: fixture,
        cell: { recording: name, kind: 'sweep', position: position.label, location, class: member } }];
    })),
    ...PARTIALS.map((partial, offset) => {
      const route = routes[(index * PARTIALS.length + offset) % routes.length]!;
      const [credential, ordinary] = credentialOf(route);
      const [piece, twin] = [partial.piece(credential), partial.piece(ordinary)];
      // A delta is part of its block's text, not a value: a piece ending it continues in the next delta.
      const replaced = !(partial.location === 'end' && position.label.includes('.event.delta.'));
      return { label: `${name} ${position.label} ${partial.name} [${route.name}]`, route, baseline: `${position.label}@${partial.name}`,
        fixture: (value: string) => position.plant(value === credential ? piece : twin, partial.location), recording: fixture,
        partials: [[piece, twin, replaced]] as const, cell: { recording: name, kind: 'partial', position: position.label, partial: partial.name } };
    }),
  ]);
  const streamRoutes = lane === 'exhaustive' ? routes.flatMap((route) => STREAM_CELLS.map((cell) => ({ route, ...cell })))
    : rotatedRoutes(factors, order, STREAM_CELLS.length).flatMap((members, cell) => members.map((route) => ({ route, ...STREAM_CELLS[cell]! })));
  const stream: PlantedCase[] = streamIndex(fixture) < 0 ? [] : streamRoutes.map(({ route, location, split }) => ({
    label: `${name} stream text at ${location} in ${split} chunk(s) [${route.name}]`, route, baseline: `stream@${location}/${split}`,
    fixture: (value: string) => plantStream(fixture, value, location, split), cell: { recording: name, kind: 'stream', location, split },
  }));
  const key = keys[0];
  const keyRoutes = lane === 'exhaustive' ? routes.flatMap((route) => LOCATIONS.map((location) => ({ route, location })))
    : rotatedRoutes(factors, order, LOCATIONS.length).flatMap((members, cell) => members.map((route) => ({ route, location: LOCATIONS[cell]! })));
  const keyed: PlantedCase[] = key ? keyRoutes.map(({ route, location }) => ({
    label: `${name} ${key.label} at ${location} [${route.name}]`, route, baseline: `${key.label}@${location}`,
    fixture: (value: string) => key.plant(value, location), recording: fixture, cell: { recording: name, kind: 'key', position: key.label, location },
  })) : [];
  const anchor = messageSplitAnchor(fixture, program.turns.at(-1)?.interruptAt !== undefined);
  const messages: PlantedCase[] = anchor < 0 ? [] : [false, true].flatMap((nextTurn) => Array.from({ length: SPLIT_CASES }, (_, index) => {
    const route = routes[(order * 2 * SPLIT_CASES + (nextTurn ? SPLIT_CASES : 0) + index) % routes.length]!;
    const [credential, ordinary] = credentialOf(route);
    const at = messageSplits(credential)[index]!;
    const pieces = (value: string) => [value.slice(0, at), value.slice(at)] as const;
    return { label: `${name} key split across messages at ${at}${nextTurn ? ', continued in the next turn' : ''} [${route.name}]`, route,
      baseline: `messages@${at}/${String(nextTurn)}`, fixture: (value: string) => splitAcrossMessages(fixture, pieces(value), nextTurn),
      program: replayProgram(splitAcrossMessages(fixture, pieces(ordinary), nextTurn)),
      partials: [[credential.slice(0, at), ordinary.slice(0, at), at * 2 >= credential.length],
        [credential.slice(at), ordinary.slice(at), (credential.length - at) * 2 >= credential.length]] as const,
      cell: { recording: name, kind: 'message', at, nextTurn } };
  }));
  return { strings: strings.length, keys: keys.length, sweep, stream, keyed, messages, anchor };
}
