// ------------------------------------------------------------------------------------------------
//                parity.ts - What a replay publishes, and whether a changed replay still publishes all of it (D36) - Node test support
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeScriptedScenario } from '../../src/testing/index.js';
import { createOpenCodeHarness, type OpenCodeHarness, type OpenCodeHarnessOptions } from './harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './outputProtection.js';
import type { ObservedAnswer } from './positions.js';
import { readPublished, VOCABULARY, type PublicReading } from './publicReading.js';
import { createTransport, type TransportEdit } from './transport.js';

type Json = Record<string, unknown>;

/** Everything the application received from one drive, in order, and how each turn, answer and operation ended. */
export interface Published {
  readonly values: readonly unknown[];
  readonly outcomes: readonly string[];
}

export interface ParityScenario {
  readonly name: string;
  readonly scenario: OpenCodeScriptedScenario;
  readonly harness?: OpenCodeHarnessOptions;
  /** Creates a fresh upstream fetch for one replay, before the parity transport edits its responses. */
  readonly createFetch?: () => typeof fetch;
  /** `conservative`: a flow only OpenCode's own answer can finish may end otherwise, never finished; `equal` by default. */
  readonly outcomes?: 'equal' | 'conservative';
  readonly drive: (harness: OpenCodeHarness) => Promise<Published>;
}

export interface ParityRun {
  readonly published: Published;
  /** Every POST, PATCH, PUT and DELETE OpenCode received, with its body, in order. */
  readonly writes: readonly string[];
  /** The message ids the provider gave its compactions, which OpenCode, and so the scripted server, use as their own. */
  readonly compactionIds: readonly string[];
  readonly diagnostics: readonly Json[];
  readonly launches: number;
  /** How many times the provider subscribed to OpenCode's event stream. */
  readonly streams: number;
  readonly answers: readonly ObservedAnswer[];
  /** Every event OpenCode sent, before any edit, with the run's directories named as the recordings name them. */
  readonly events: readonly Json[];
  readonly replaced: readonly unknown[];
  readonly touched: number;
  /** Frames and answers the provider received as other bytes than OpenCode sent. */
  readonly wire: number;
}

/**
 * One drive on a fresh instance, whose `fetch` is the transport carrying `edit`. Its self-check: a changed replay counts
 * only when the provider received other bytes than OpenCode sent, and the recorded replay forwards OpenCode's bytes.
 */
export async function runParity(source: ParityScenario, edit: TransportEdit = {}): Promise<ParityRun> {
  const run = await replay(source, edit);
  const changes = Object.values(edit).some((member) => member !== undefined);
  assert.ok(changes ? run.wire > 0 : run.wire === 0, changes
    ? `${source.name}: the case left every byte the provider received as OpenCode sent it; it never reached the wire`
    : `${source.name}: the recorded replay changed bytes OpenCode sent`);
  return run;
}

/** A prompt's submission id and a compaction's message id are new on every request, so two replays compare them by shape. */
const freshIds = (body: string) => body.replace(/"agenaiSubmission":"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"/gu, '"agenaiSubmission":"<submission>"')
  .replace(/^\{"id":"msg_[0-9a-f]{12}[0-9A-Za-z]{14}"\}$/u, '{"id":"<compaction>"}');

async function replay(source: ParityScenario, edit: TransportEdit): Promise<ParityRun> {
  const diagnostics: Json[] = [];
  let opened: OpenCodeHarness | undefined;
  const transport = createTransport(edit, source.createFetch?.(), () => (opened?.requests() ?? [])
    .filter((entry) => entry.kind === 'request' && entry.method !== 'GET').map((entry) => entry.body));
  const harness = opened = await createOpenCodeHarness(source.scenario, { ...source.harness,
    options: { ...source.harness?.options, fetch: transport.fetch, onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push({ ...diagnostic }); } } });
  try {
    const published = await source.drive(harness);
    // Diagnostics reach the sink after the failure reporter reads their facts.
    await delay(20);
    const local = (value: unknown) => JSON.parse(JSON.stringify(value ?? null).replaceAll(harness.root, '<root>')) as unknown;
    const requests = harness.requests();
    return {
      published: { values: local(published.values) as unknown[], outcomes: published.outcomes },
      writes: requests.filter((entry) => entry.kind === 'request' && entry.method !== 'GET')
        .map((entry) => `${entry.method} ${entry.path} ${freshIds(JSON.stringify(local(entry.body)))}`),
      compactionIds: requests.flatMap((entry) => (entry.kind === 'request' && String(entry.path).endsWith('/compact')
        && typeof entry.body?.id === 'string' ? [entry.body.id as string] : [])),
      diagnostics: [...diagnostics], launches: requests.filter((entry) => entry.kind === 'launch').length,
      streams: requests.filter((entry) => entry.kind === 'request' && entry.path === '/api/event').length,
      // Compare traffic from the same window as the write log. Disposal can still deliver replies and echoes.
      answers: [...transport.answers], replaced: [...transport.replaced], touched: transport.touched(), wire: transport.wire(),
      // The scripted server names this run's directories where the recordings name their sanitized ones.
      events: transport.events.map((event) => JSON.parse(JSON.stringify(event).replaceAll(harness.workspace, '/srv/agenai/workspace')
        .replaceAll(harness.home, '/home/someone')) as Json),
    };
  } finally {
    await harness.dispose();
  }
}

/** How a flow that only OpenCode's own answer can finish may end instead, under the `conservative` outcome policy. */
const UNFINISHED = new Set(['failed', 'expired', 'canceled', 'unknown', 'rejected', 'delivery_uncertain', 'unavailable', 'unauthenticated']);

// ------------------------------------------------------------------------------------------------
//                Comparisons
// ------------------------------------------------------------------------------------------------

/**
 * Every request of the recorded replay reaches the application with its prompt and every option and field, compared in
 * full by native id; with `opened`, only those the changed replay opened, each in full.
 */
export function assertRequests(before: PublicReading, after: PublicReading, label: string, scope: 'all' | 'opened' = 'all'): void {
  for (const [native, request] of before.requests) {
    if (scope === 'opened' && !after.requests.has(native)) continue;
    assert.deepEqual(after.requests.get(native), request, `${label}: request ${native} reached the application with its prompt and every option`);
  }
  if (scope === 'opened') assert.deepEqual([...after.requests.keys()].filter((native) => !before.requests.has(native)), [], `${label}: no request the recording lacks`);
}

/** Subjects whose public record types differ in order or number, as `<subject>: <recorded> → <changed>`. */
const NOTICE = 'runtime.warning';
const others = (types: readonly string[]) => types.filter((type) => type !== NOTICE).join(' ');
const notices = (types: readonly string[]) => types.filter((type) => type === NOTICE).length;

function sequenceChanges(before: PublicReading, after: PublicReading): readonly string[] {
  return [...new Set([...before.sequences.keys(), ...after.sequences.keys()])].flatMap((subject) => {
    const [recorded, changed] = [before.sequences.get(subject) ?? [], after.sequences.get(subject) ?? []];
    // A classification read as a failure where the recording read an interrupt adds OpenCode's notice; none may go missing.
    if (others(recorded) === others(changed) && notices(changed) >= notices(recorded)) return [];
    return [`${subject}: ${recorded.join(' ') || '(none)'} → ${changed.join(' ') || '(none)'}`];
  });
}

/** Vocabulary slots a changed classification moved, added or removed other than to a conservative reading. */
function slotChanges(before: PublicReading, after: PublicReading, unfinished: boolean): readonly string[] {
  const allowed = (key: string, value: string | undefined) => (value === undefined ? VOCABULARY[key]?.absent === true
    : VOCABULARY[key]!.conservative.includes(value) || (unfinished && key === 'status' && UNFINISHED.has(value)));
  const changes: string[] = [];
  // A notice's slots are a multiset per subject: an added notice moves the ones after it, and none may go missing.
  const notice = (slot: string) => / runtime\.warning#\d+ /u.test(slot);
  const unnumbered = (slot: string, value: string) => `${slot.replace(/ runtime\.warning#\d+ /u, ' runtime.warning ')}=${value}`;
  const noticed = new Map<string, number>();
  for (const [slot, now] of after.slots) if (notice(slot)) noticed.set(unnumbered(slot, now.value), (noticed.get(unnumbered(slot, now.value)) ?? 0) + 1);
  for (const [slot, was] of before.slots) {
    if (notice(slot)) {
      const left = noticed.get(unnumbered(slot, was.value)) ?? 0;
      if (left > 0) noticed.set(unnumbered(slot, was.value), left - 1);
      else changes.push(`${slot}: ${was.value} → (none)`);
      continue;
    }
    const now = after.slots.get(slot)?.value;
    if (now !== was.value && !allowed(was.key, now)) changes.push(`${slot}: ${was.value} → ${now ?? '(none)'}`);
  }
  for (const [slot, now] of after.slots) {
    if (!notice(slot) && !before.slots.has(slot) && !allowed(now.key, now.value)) changes.push(`${slot}: (none) → ${now.value}`);
  }
  return changes;
}

// ------------------------------------------------------------------------------------------------
//                Parity
// ------------------------------------------------------------------------------------------------

/** Every way the changed run ended that the recorded one did not is a way of not finishing: nothing unfinished reads as finished. */
export function assertUnfinished(recorded: ParityRun, run: ParityRun, label: string): void {
  const finished = run.published.outcomes.filter((outcome) => !recorded.published.outcomes.includes(outcome) && !UNFINISHED.has(outcome.split(' ').at(-1)!));
  assert.deepEqual(finished, [], `${label}: nothing OpenCode did not finish reads as finished`);
}

/** Every text in the bodies of what the provider wrote to OpenCode. */
function writtenTexts(run: ParityRun): ReadonlySet<string> {
  const texts = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === 'string') texts.add(value);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
  };
  for (const write of run.writes) walk(JSON.parse(write.slice(write.indexOf(' ', write.indexOf(' ') + 1) + 1)));
  return texts;
}

/**
 * A position whose every value OpenCode sent is one the provider wrote itself, in either run (a session's variant, a
 * permission's reply), is OpenCode's echo of the provider's own write: another value there says OpenCode applied something else.
 */
export function isEcho(recorded: ParityRun, run: ParityRun): boolean {
  const own = new Set([...writtenTexts(recorded), ...writtenTexts(run)]);
  return run.replaced.length > 0 && run.replaced.every((value) => typeof value === 'string' && own.has(value));
}

/** What only turn teardown and close write unasked: OpenCode's `reject`, a question's cancel, the turn's interrupt and its inbox removal. */
const TEARDOWN = /^(?:POST \S+\/permission\/\S+\/reply \{"decision":"reject"\}|DELETE \S+\/form\/\S+ null|POST \S+\/interrupt null|DELETE \S+\/inbox\/\S+ null)$/u;

/**
 * A changed echo never confirms the provider's write: what needed it ends unfinished. The runtime then refuses the
 * session (D47), so closing it tears down the turn OpenCode still runs; nothing else is written that the recorded run did not.
 * Each request OpenCode asked before then reached the application in full.
 */
export function assertEcho(recorded: ParityRun, run: ParityRun, label: string): void {
  assertUnfinished(recorded, run, label);
  assertRequests(readPublished(recorded.published.values, run.replaced, {}, recorded.events),
    readPublished(run.published.values, run.replaced, {}, run.events), label, 'opened');
  assert.deepEqual(run.writes.filter((write) => !recorded.writes.includes(write) && !TEARDOWN.test(write)), [],
    `${label}: no other setter, cancel or rollback`);
}

/** Diagnostics a case may add: OpenCode sent a kind or a value the provider does not know. */
const TOLERATED = new Set(['opencode_value_unrecognized', 'opencode_event_unrecognized', 'opencode_field_unrecognized']);

/** Checks that drift diagnostics name only a position, once per instance, and carry no native value. */
export function diagnosticPaths(before: ParityRun, after: ParityRun, reasonCode: string): readonly string[] {
  const known = new Set(before.diagnostics.map((entry) => JSON.stringify(entry)));
  const added = after.diagnostics.filter((entry) => entry.reasonCode === reasonCode && !known.has(JSON.stringify(entry)));
  const paths = added.map(({ valuePath, ...diagnostic }) => {
    assert.deepEqual(diagnostic, { reasonCode, exitCode: null, signal: null, stderrBytes: 0 });
    assert.equal(typeof valuePath, 'string');
    return String(valuePath);
  });
  assert.equal(new Set(paths).size, paths.length);
  return paths;
}

/**
 * The changed replay keeps OpenCode's process, its event stream and every later turn; brings every request with its
 * prompt and every option; writes exactly what the recorded replay wrote; gives each subject the same public events in
 * the same order; publishes every leaf as often; and reads each vocabulary slot it changed only conservatively.
 */
export function assertParity(recorded: ParityRun, run: ParityRun, label: string, options: Readonly<{
  outcomes?: ParityScenario['outcomes'];
  /** Keys the conservative reading's protocol shape has no place for, each with the reason; left out of every comparison. */
  unrepresentable?: Readonly<Record<string, string>>;
}> = {}): void {
  assert.deepEqual([run.launches, run.streams], [recorded.launches, recorded.streams], `${label}: OpenCode's process and event stream stayed up`);
  if (options.outcomes === 'conservative') assertUnfinished(recorded, run, label);
  else assert.deepEqual(run.published.outcomes, recorded.published.outcomes, `${label}: every turn, answer and operation ended as recorded`);
  const before = readPublished(recorded.published.values, run.replaced, options.unrepresentable, recorded.events);
  const after = readPublished(run.published.values, run.replaced, options.unrepresentable, run.events);
  assertRequests(before, after, label);
  assert.deepEqual(run.writes, recorded.writes, `${label}: what the provider wrote to OpenCode`);
  assert.deepEqual(sequenceChanges(before, after), [], `${label}: each subject's public events, in order`);
  const missing = [...before.leaves].filter(([leaf, count]) => (after.leaves.get(leaf) ?? 0) < count)
    .map(([leaf, count]) => `${leaf} ×${count - (after.leaves.get(leaf) ?? 0)}`);
  assert.deepEqual(missing, [], `${label}: leaves the recorded replay published, as often`);
  const absent = [...before.present].filter((leaf) => !after.present.has(leaf) && !after.leaves.has(leaf));
  assert.deepEqual(absent, [], `${label}: leaves of the recorded replay's uncounted events`);
  assert.deepEqual(slotChanges(before, after, options.outcomes === 'conservative'), [], `${label}: a changed classification reads only conservatively`);
  const known = new Set(recorded.diagnostics.map((entry) => JSON.stringify(entry)));
  assert.deepEqual(run.diagnostics.filter((entry) => !known.has(JSON.stringify(entry)) && !TOLERATED.has(String(entry.reasonCode))), [],
    `${label}: no failure was reported`);
}
