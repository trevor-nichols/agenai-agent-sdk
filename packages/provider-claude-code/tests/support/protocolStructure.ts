// ------------------------------------------------------------------------------------------------
//                protocolStructure.ts - Short credentials planted in a recording never alter a protocol value (checklist 6)
// ------------------------------------------------------------------------------------------------
// Short credentials equal to substrings of every kind, status, code and id prefix the provider emits
// (collected from every recording's own outputs, `tool`, `call`, `command`, `completed` and `claude_code_`
// among them), declared in `extraSecretValues` or inherited as a short sign-in variable, are planted in
// recordings. Each replay goes through the validating registry: every turn completes with the
// outcome it had without a credential, no error is added, every protocol value (kinds, statuses, states,
// outcomes, codes, stream and change kinds, request and field kinds) and every identifier is one the
// credential-free run published, as often, and no field name is altered.
// The exhaustive lane plants every word in every recording. The default lane plants in each recording only the words that
// can reach its published text: the guard changes nothing unless some run of a protected spelling (the word, or the
// `encodeURIComponent` spelling the inherited route also learns) at least half its length occurs in a published string or in
// a stream's joined text, since a whole occurrence, a held start (D56) and a value starting inside one each contain such a
// run. A word absent from all of them leaves the recording's output as its credential-free run published it. A run made
// only of the characters a replay's per-run values use (an id's hex, a timestamp) counts as present, as another run's ids
// may hold it, so the selection is the same on every run.

import assert from 'node:assert/strict';
import test from 'node:test';

import { listClaudeCodeFixtures, loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { logCase, logEvidence } from './caseLog.js';
import { pool } from './credentialRuns.js';
import { producible, replayProgram } from './program.js';
import { REPLAY_SUITE_MS, replayFixture, timerFailures, type ReplayResult } from './replay.js';
import { PLACEHOLDER } from './routes.js';

export type StructureLane = 'default' | 'exhaustive';
/** Files the default lane's recordings are spread over. */
export const STRUCTURE_SHARDS = 4;

/** Fields whose values are protocol values the provider writes itself. */
const PROTOCOL_VALUES = new Set(['type', 'itemKind', 'status', 'state', 'outcome', 'code', 'streamKind', 'changeKind', 'category', 'requestKind',
  'fieldKind', 'decision', 'kind', 'role', 'sensitivity', 'reason', 'persistence', 'trigger']);
/** Machine identifiers, which pass verbatim (checklist item 6). */
const IDS = /(?:^|\.)(?:itemId|parentItemId|requestId|collaborationId|parentCollaborationId|rootCollaborationId|artifactId|fieldId|optionId|conversationId|historyAnchor|modelId)$/u;

type Output = { event?: { type?: string; payload?: { streamKind?: string; itemId?: string; delta?: string; code?: string } } };

function walk(value: unknown, path: string, visit: (path: string, key: string, value: unknown) => void): void {
  if (Array.isArray(value)) value.forEach((entry) => walk(entry, path, visit));
  else if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      visit(path, key, entry);
      walk(entry, `${path}.${key}`, visit);
    }
  }
}

const refusal = (output: Output) => output.event?.type === 'runtime.warning' && output.event.payload?.code === 'claude_code_identifier_refused';

/**
 * Every protocol value and identifier, in publication order. Content deltas are left out of the order, because a credential in
 * streamed text changes how the text is chunked; their stream kinds are compared as a set.
 */
function protocolValues(result: ReplayResult): string[] {
  const values: string[] = [];
  for (const output of result.outputs as readonly Output[]) {
    if (output.event?.type === 'content.delta' || refusal(output)) continue;
    walk(output, '', (path, key, value) => {
      if (typeof value !== 'string') return;
      // A plan artifact's id ends in a digest of the bytes it publishes, so it follows the published text.
      const shown = key === 'artifactId' ? value.replace(/:[0-9a-f]{32}$/u, ':<digest>') : value;
      if (PROTOCOL_VALUES.has(key) || IDS.test(`${path}.${key}`)) values.push(`${path.endsWith('.providerRefs') ? 'ref.' : ''}${key}=${shown}`);
    });
  }
  return values;
}

/**
 * The one change a planted value may make to identifiers (checklist item 6): an optional ref equal to it as a whole (or a fork
 * anchor holding it) is left out, and a request id whose native part equals it is the provider's own.
 */
function exempt(values: readonly string[], word: string): { readonly kept: string[]; readonly omittable: number } {
  const omittable = (value: string) => value.startsWith('ref.') && (value.endsWith(`=${word}`)
    || (value.startsWith('ref.historyAnchor=') && value.split(':').includes(word)));
  const request = (value: string) => (value.startsWith('requestId=') && value.endsWith(`:${word}`) ? value.slice(0, -word.length - 1) : value);
  return { kept: values.filter((value) => !omittable(value)).map(request), omittable: values.filter(omittable).length };
}

const streamKinds = (result: ReplayResult) => [...new Set((result.outputs as readonly Output[])
  .filter((output) => output.event?.type === 'content.delta').map((output) => output.event!.payload!.streamKind))].sort().join(',');

const outcomes = (result: ReplayResult) => protocolValues(result).filter((value) => value.startsWith('outcome='));

/** Short credentials: substrings of every protocol value and id prefix, plus the ones the review names. */
function plants(baselines: readonly ReplayResult[]): string[] {
  const words = new Set(['tool', 'call', 'command', 'completed', 'claude_code_', 'claude', 'started', 'running', 'item']);
  for (const value of baselines.flatMap(protocolValues)) {
    const text = value.slice(value.search(/[=^]/u) + 1);
    // The replay's own placeholders (`<conversation>`, `<nonce>`) stand for per-run values and are not planted.
    if (text.length <= 24 && !text.includes('<')) words.add(text);
    for (const token of text.split(/[^A-Za-z]+/u)) if (token.length >= 3) words.add(token);
    if (text.startsWith('claude_code_')) words.add('claude_code_');
  }
  return [...words].sort();
}

/** What `result` published: its outputs as JSON, and each stream's joined text. */
function publishedTexts(result: ReplayResult): readonly string[] {
  const streams = new Map<string, string>();
  for (const output of result.outputs as readonly Output[]) {
    const payload = output.event?.type === 'content.delta' ? output.event.payload : undefined;
    if (payload?.itemId !== undefined) streams.set(payload.itemId, `${streams.get(payload.itemId) ?? ''}${payload.delta ?? ''}`);
  }
  return [JSON.stringify(result.outputs), ...streams.values()];
}

/** What a replay's per-run values are written in: the hex of a usage or query id, and a timestamp's digits and separators. */
const VOLATILE = /^[0-9a-fTZ:.-]+$/u;

/**
 * Whether a run at least half of `word`'s length, of any spelling the guard learns of it, occurs in what `result` published. A run
 * of per-run characters alone may occur in another run's ids or timestamps, so it reaches every recording.
 */
function reaches(result: ReplayResult, word: string): boolean {
  const texts = publishedTexts(result);
  return [...new Set([word, encodeURIComponent(word)])].some((spelling) => {
    const run = Math.ceil(spelling.length / 2);
    return Array.from({ length: spelling.length - run + 1 }, (_, at) => spelling.slice(at, at + run))
      .some((piece) => VOLATILE.test(piece) || texts.some((text) => text.includes(piece)));
  });
}

export interface StructureRun {
  readonly names: readonly string[];
  readonly words: readonly string[];
  readonly baselines: ReadonlyMap<string, ReplayResult>;
  readonly fixture: (name: string) => ClaudeCodeSdkFixture;
  readonly input: (name: string) => { program: ReturnType<typeof replayProgram> };
}

/** Every recording's credential-free run, and the words collected from all of them. */
export async function structureBaselines(): Promise<StructureRun> {
  const names = listClaudeCodeFixtures();
  const fixtures = new Map(names.map((name) => [name, producible(loadClaudeCodeFixture(name))]));
  const input = (name: string) => ({ program: replayProgram(fixtures.get(name)!) });
  const baselines = new Map<string, ReplayResult>();
  // Each replay gets its own copy: the scripted SDK writes live ids into the events it replays.
  const fixture = (name: string) => structuredClone(fixtures.get(name)!);
  await pool(names, 8, async (name) => {
    const baseline = await replayFixture(fixture(name), {}, input(name));
    baselines.set(name, baseline);
    logCase('structure', { recording: name, run: 'credential-free' });
    logEvidence('structure', { recording: name, texts: publishedTexts(baseline) });
  });
  return { names, words: plants([...baselines.values()]), baselines, fixture, input };
}

/** The cells of `recordings` in `lane`: each word, declared or (every other word) inherited as AZURE_PASSWORD. */
export function structureCells(run: StructureRun, recordings: readonly string[], lane: StructureLane) {
  return recordings.flatMap((name) => run.words.flatMap((word, index) => (lane === 'exhaustive' || reaches(run.baselines.get(name)!, word)
    ? [{ name, word, inherited: index % 2 === 1 }] : [])));
}

/** Plants each cell and returns what it changed beyond what checklist item 6 allows. */
export async function structureFailures(run: StructureRun, cells: readonly { name: string; word: string; inherited: boolean }[]): Promise<string[]> {
  const failures: string[] = [];
  await pool(cells, 8, async ({ name, word, inherited }) => {
    const label = `${name} with ${JSON.stringify(word)} ${inherited ? 'inherited as AZURE_PASSWORD' : 'declared'}`;
    const options = inherited ? { env: { AZURE_PASSWORD: word } } : { extraSecretValues: [word] };
    const planted = await replayFixture(run.fixture(name), options, run.input(name));
    logCase('structure', { recording: name, word, mode: inherited ? 'inherited' : 'declared', run: 'planted' });
    const baseline = run.baselines.get(name)!;
    const timers = timerFailures(label, { baseline, planted });
    if (timers.length > 0) { failures.push(...timers); return; }
    if (planted.errors.length > baseline.errors.length) failures.push(`${label}: ${String((planted.errors.at(-1) as Error)?.message).slice(0, 160)}`);
    if (JSON.stringify(outcomes(planted)) !== JSON.stringify(outcomes(baseline))) failures.push(`${label}: outcomes ${outcomes(planted).join(',')}`);
    if (streamKinds(planted) !== streamKinds(baseline)) failures.push(`${label}: stream kinds ${streamKinds(planted)}`);
    // An altered value changes the multiset; where a prompt lands among neighbouring items may vary, as in support/compare.ts.
    const [plantedIds, baselineIds] = [exempt(protocolValues(planted), word), exempt(protocolValues(baseline), word)];
    const refused = (planted.outputs as readonly Output[]).some(refusal);
    if (plantedIds.omittable > 0) failures.push(`${label}: an optional identifier equal to the credential was published`);
    if (refused !== baselineIds.omittable > 0) failures.push(`${label}: refusal warning ${refused} where ${baselineIds.omittable} optional identifiers equal the credential`);
    const counts = (values: readonly string[]) => values.reduce((map, value) => map.set(value, (map.get(value) ?? 0) + 1), new Map<string, number>());
    const [now, was] = [counts(plantedIds.kept), counts(baselineIds.kept)];
    const changed = [...new Set([...now.keys(), ...was.keys()])].filter((value) => now.get(value) !== was.get(value));
    if (changed.length > 0) failures.push(`${label}: protocol values ${changed.map((value) => `${value} ${now.get(value) ?? 0} vs ${was.get(value) ?? 0}`).join(', ')}`);
    walk(planted.outputs, '', (_path, key, value) => {
      if (key.includes(PLACEHOLDER) || (PROTOCOL_VALUES.has(key) && typeof value === 'string' && value.includes(PLACEHOLDER))) failures.push(`${label}: ${key} altered`);
    });
  });
  return [...new Set(failures)];
}

/** One test: `lane`'s cells of the recordings at list positions `shard` modulo `shards` (every recording with one shard). */
export function structureRecordings(lane: StructureLane, shard = 0, shards = 1): void {
  const recordings = listClaudeCodeFixtures().filter((_name, order) => order % shards === shard);
  test(`short credentials equal to the provider's kinds, statuses, codes and id prefixes never alter a protocol value, and every turn completes: ${recordings.join(', ')}`,
    { timeout: REPLAY_SUITE_MS }, async () => {
      const run = await structureBaselines();
      assert.ok(['tool', 'call', 'command', 'completed', 'claude_code_', 'dynamic_tool_call', 'command_execution'].every((word) => run.words.includes(word)), run.words.join(' '));
      const cells = structureCells(run, recordings, lane);
      const failures = await structureFailures(run, cells);
      for (const failure of failures.slice(0, 30)) process.stdout.write(`STRUCTURE FAILURE ${failure}\n`);
      process.stdout.write(`${cells.length} planted cells: ${run.words.length} short credentials, ${recordings.length} recordings\n`);
      assert.deepEqual(failures, []);
    });
}
