// ------------------------------------------------------------------------------------------------
//                plantingReplay.ts - The three replays of the credential differential and their comparison - Node test support
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';

import { OPENCODE_CREDENTIAL_PLACEHOLDER } from '../../src/node/credentials.js';
import { assertSameReplay, maskedIdentifier, publicTexts, splitIdentifiers, Unordered, type ReplayRecord } from './differential.js';
import { OPENCODE_TEST_SESSION } from './harness.js';
import { ORDINARY, PLANTED, textOf, UNECHOED_KEY, VOCABULARY_KEYS } from './planting.js';
import { baselineOf, ROUTES, type PlantingRoute, type RouteHarness } from './plantingRoutes.js';
import type { publishedView } from './publishedView.js';

/** The bound session's id must round-trip unchanged, so it is never planted; a credential in it is refused (credentialSources). */
export const KEPT: ReadonlySet<string> = new Set([OPENCODE_TEST_SESSION]);
export const PASSES = [
  { id: 'text', fields: 'every string field but the vocabulary', name: 'every string field but the vocabulary, with a display policy',
    skip: VOCABULARY_KEYS, policy: true },
  { id: 'all', fields: 'every string field, the vocabulary included', name: 'every string field, the vocabulary included, with no display policy',
    skip: new Set<string>(), policy: false },
] as const;
export type PlantingPass = (typeof PASSES)[number];

/** A credential, an ordinary value of its length and characters, and a key of that route OpenCode never echoes. */
export interface PlantedValues {
  readonly credential: string;
  readonly ordinary: string;
  readonly unechoed: string;
  /** What the credential's route carries when the planted credential is another form of it (a key file a tool converted); the credential itself otherwise. */
  readonly key?: string;
  /** The credential is a key's PEM export without its final line feed, which the set learns with it: a line feed after it is replaced too. */
  readonly lineEnded?: true;
}
export const PLANTED_VALUES: PlantedValues = Object.freeze({ credential: PLANTED, ordinary: ORDINARY, unechoed: UNECHOED_KEY });

/**
 * The three replays of one position on one route: the credential reaching OpenCode by that route; an ordinary value of
 * its length in its place, with a key OpenCode never echoes on the same route; and that ordinary value with no
 * credential configured at all.
 */
export const plantingRuns = (values: PlantedValues) => Object.freeze({
  credential: { planted: values.credential, key: (values.key ?? values.credential) as string | undefined },
  ordinary: { planted: values.ordinary, key: values.unechoed as string | undefined },
  baseline: { planted: values.ordinary, key: undefined as string | undefined },
});
export const RUNS = plantingRuns(PLANTED_VALUES);
export type PlantingRuns = ReturnType<typeof plantingRuns>;
export type PlantingRun = PlantingRuns[keyof PlantingRuns];
export type PlantedReplays<T extends ReplayRecord = ReplayRecord> = Readonly<Record<keyof PlantingRuns, T>>;

/**
 * Each route's three replays. A baseline configures no credential, so the spawned routes share one; an attached server
 * and the late catalog's replays, which start with OpenCode's own notice, have their own.
 */
export async function replayRoutes<T extends ReplayRecord>(replay: (route: PlantingRoute, run: PlantingRun) => Promise<T>,
  routes: readonly PlantingRoute[] = ROUTES, kindOf: (route: PlantingRoute) => string = baselineOf,
  runs: PlantingRuns = RUNS): Promise<ReadonlyMap<PlantingRoute, PlantedReplays<T>>> {
  const baselines = new Map<string, T>();
  const replays = new Map<PlantingRoute, PlantedReplays<T>>();
  for (const route of routes) {
    const kind = kindOf(route);
    if (!baselines.has(kind)) baselines.set(kind, await replay(route, runs.baseline));
    replays.set(route, { credential: await replay(route, runs.credential), ordinary: await replay(route, runs.ordinary), baseline: baselines.get(kind)! });
  }
  return replays;
}

/** A flow the planted vocabulary breaks ends as uncertain after this much silence instead of OpenCode's 45 seconds. */
export const PLANTING_SILENCE_MS = 15_000;

export const writesOf = (harness: Pick<RouteHarness, 'requests'>) => harness.requests().filter((entry) => entry.kind === 'request' && entry.method !== 'GET')
  .map((entry) => ({ method: entry.method, path: entry.path, query: entry.query, body: entry.body ?? null }));

/** The view without its copy of the outputs, which are compared as the application reads them. */
export const withoutEvents = ({ events: _events, inspected, ...view }: Awaited<ReturnType<typeof publishedView>>) =>
  ({ ...view, inspected: new Unordered(inspected) });

/** Whatever the planted value breaks still counts: its error is part of what the application receives. */
export async function captured<T>(errors: unknown[], work: () => T | Promise<T>): Promise<T | undefined> {
  try { return await work(); } catch (error) {
    errors.push(error);
    return undefined;
  }
}

const occurrences = (value: unknown, text: string) => textOf(value).split(text).length - 1;

/**
 * Where a cut ended a stream inside the planted value: the `length` characters of it that had streamed. D56 resolves a
 * held beginning of at least half the credential to the placeholder and releases a shorter one as written.
 */
export function cutFragment(length: number): readonly [ordinary: string, shown: string] {
  return [ORDINARY.slice(0, length), length * 2 >= PLANTED.length ? OPENCODE_CREDENTIAL_PLACEHOLDER : PLANTED.slice(0, length)];
}

export interface PlantedComparison {
  /** The beginnings a cut left streamed (`cutFragment`). */
  readonly fragments?: readonly (readonly [ordinary: string, shown: string])[];
  /**
   * Native values that split the value across one public stream: each ordinary value's text, and what the credential's
   * replay publishes for it (`siteShown`).
   */
  readonly splits?: readonly (readonly [ordinary: string, shown: string])[];
  /** What the route itself decides (an API key's authentication state, say), left out of the comparison with no credential alone. */
  readonly routeFacts?: (published: ReplayRecord['public']) => ReplayRecord['public'];
  readonly values?: PlantedValues;
}

/**
 * The checklist's differential (item 6) over one position's three replays. The credential reaches nothing public and
 * is published as the placeholder at least once; the credential and ordinary replays match with the values
 * substituted; the ordinary replay publishes and writes exactly what the replay with no credential does; and with no
 * credential nothing is replaced, so a value selected as a credential in every replay still fails. No stretch of half
 * the credential, from any of its characters, may appear in any public text (`publicTexts`: every field, evidence
 * included, each list's parts joined and each stream's deltas joined): with D56, what a stream releases of a credential
 * is under half of it, and every field that mirrors streamed text shows what the stream showed.
 */
export function comparePlanted(label: string, replays: PlantedReplays, comparison: PlantedComparison = {}): void {
  const { fragments = [], splits = [], routeFacts = (published) => published, values = PLANTED_VALUES } = comparison;
  // Identifiers pass verbatim (item 6): each is the ordinary replay's with the credential in the ordinary value's place.
  const [credential, ordinary, baseline] = [replays.credential, replays.ordinary, replays.baseline].map((replay) => {
    const { masked, identifiers } = splitIdentifiers(replay.public);
    return { replay: { ...replay, public: masked as ReplayRecord['public'] }, identifiers };
  }) as [{ replay: ReplayRecord; identifiers: readonly string[] }, { replay: ReplayRecord; identifiers: readonly string[] },
    { replay: ReplayRecord; identifiers: readonly string[] }];
  // A set: how many transitions name an identifier, and how often the policy is asked about it, follows timing.
  const roots = [...replays.credential.roots, ...replays.ordinary.roots];
  const distinct = (identifiers: readonly string[]) => [...new Set(identifiers.map((identifier) => maskedIdentifier(identifier, roots)))].sort();
  assert.deepEqual(distinct(credential.identifiers), distinct(ordinary.identifiers.map((identifier) => identifier.replaceAll(values.ordinary, values.credential))),
    `${label}: every identifier is published as OpenCode wrote it`);
  comparePublished(label, { credential: credential.replay, ordinary: ordinary.replay, baseline: baseline.replay },
    { fragments, splits, routeFacts, values }, credential.identifiers.some((identifier) => identifier.includes(values.credential)));
}

function comparePublished(label: string, { credential, ordinary, baseline }: Readonly<{ credential: ReplayRecord; ordinary: ReplayRecord; baseline: ReplayRecord }>,
  { fragments, splits, routeFacts, values }: Required<PlantedComparison>, inIdentifier: boolean): void {
  assert.deepEqual(Object.keys(credential.public).filter((key) => occurrences(credential.public[key], values.credential) > 0), [],
    `${label}: these public values carry the credential`);
  const texts = publicTexts(credential.public);
  const half = Math.ceil(values.credential.length / 2);
  for (let start = 0; start + half <= values.credential.length; start += 1) {
    const stretch = values.credential.slice(start, start + half);
    assert.ok(!texts.some((text) => text.includes(stretch)), `${label}: ${half} characters of the credential from its character ${start} were published`);
  }
  assert.ok(inIdentifier || occurrences(credential.public, OPENCODE_CREDENTIAL_PLACEHOLDER) > 0,
    `${label}: the credential replay published neither a placeholder nor an identifier holding it`);
  assertSameReplay(label, { credential, ordinary,
    values: { credential: values.credential, ordinary: values.ordinary, placeholder: OPENCODE_CREDENTIAL_PLACEHOLDER, fragments, splits,
      ...(values.lineEnded ? { lineEnded: true } : {}) } });
  assertSameReplay(`${label}, the ordinary value against no credential configured`, { credential: { ...ordinary, public: routeFacts(ordinary.public) },
    ordinary: { ...baseline, public: routeFacts(baseline.public) } });
  assert.deepEqual(Object.keys(baseline.public).filter((key) => occurrences(baseline.public[key], OPENCODE_CREDENTIAL_PLACEHOLDER) > 0), [],
    `${label}: with no credential configured, these public values had something replaced`);
}
