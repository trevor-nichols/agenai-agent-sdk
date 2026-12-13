// ------------------------------------------------------------------------------------------------
//                credentialCompare.ts - The differential verdict for one planted position (checklist 6)
// ------------------------------------------------------------------------------------------------
// Three replays of the same position: the credential under a route, an ordinary value of the same
// length under the same route, and the ordinary value with no credential configured. The credential
// reaches no output, returned value, diagnostic, error or display-policy input. Public outputs and
// returned values match once the placeholder stands for each planted value (every field kept, evidence
// and summaries included: object keys, `value` fields, structured output, providerRefs; no stream kind's
// text and no run of summaries assembles it across items; stream text joined per item, so chunk
// boundaries do not count; machine identifiers are not text and pass verbatim, so the credential may
// stand only in identifier fields; a cut stream's streamed prefixes and a partial plant's pieces read as the placeholder too, and a
// piece D56 replaces is never published at all). An artifact's size and
// digests are checked against the bytes it publishes instead, and evidence byte counts (measured over
// the published data) move only by the placeholder's difference in length. The guard leaves ordinary text exactly as the credential-free run publishes it
// (a held item's deltas may come later, D56, nothing else changing), the
// replies written to Claude Code carry the native values, and no prompt is withheld. A replay whose
// drive deadline or learning budget fired is a timing failure, reported alone (support/replay.ts).

import { createHash } from 'node:crypto';

import { VOLATILE_KEYS } from './compare.js';
import { timerFailures, type ReplayResult } from './replay.js';
import { PLACEHOLDER } from './routes.js';

/** Fields holding machine identifiers (checklist item 6): verbatim, never judged as text. A warning's `component` names its request by id. */
const IDENTIFIER_KEY = /(?:Id|Ids)$|^(?:historyAnchor|currentValue|component)$/u;
const withoutIdentifiers = (value: unknown) => JSON.stringify(value, (key, entry: unknown) => (IDENTIFIER_KEY.test(key) ? '<identifier>' : entry));
/** A plan artifact id ends in a digest of the plan. */
/** Evidence byte counts, which the runtime measures over the data the provider published (replaced). */
const SIZE_KEY = /\.(?:dataBytes|originalDataBytes)$/u;
const CONTENT_DIGEST = /(claude-plan:[^:"]+:\d+:)[0-9a-f]{32}/gu;

/** Outputs with content deltas joined per item and per-run clocks and ids blanked. */
function comparable(values: readonly unknown[]): unknown {
  const joined: unknown[] = [];
  const streams = new Map<string, { delta: string }>();
  for (const output of values as { kind?: string; event?: { type: string; payload: { itemId: string; delta: string } } }[]) {
    if (output?.kind === 'event' && output.event?.type === 'content.delta') {
      const stream = streams.get(output.event.payload.itemId);
      if (stream) { stream.delta += output.event.payload.delta; continue; }
      const copy = { ...output.event.payload };
      streams.set(copy.itemId, copy);
      joined.push({ delta: copy });
      continue;
    }
    joined.push(output);
  }
  return JSON.parse(JSON.stringify(joined, (key, value: unknown) => (VOLATILE_KEYS.has(key) ? '<per-run>'
    : key === 'digest' && value !== null && typeof value === 'object' ? { ...value, value: '<derived>' }
      : key === 'byteSize' ? '<derived>'
        : typeof value === 'string' ? value.replace(CONTENT_DIGEST, '$1<derived>') : value)));
}

/** Each stream kind's text across every item, and the items' summaries, each concatenated in publication order. */
function acrossBlocks(values: readonly unknown[]): readonly string[] {
  const streams = new Map<string, string>();
  let summaries = '';
  for (const output of values as { kind?: string; event?: { type: string; payload: { streamKind?: string; delta?: string; summary?: unknown } } }[]) {
    if (output?.kind !== 'event' || !output.event) continue;
    const { type, payload } = output.event;
    if (type === 'content.delta') streams.set(payload.streamKind!, `${streams.get(payload.streamKind!) ?? ''}${payload.delta}`);
    if (type === 'item.completed' && typeof payload.summary === 'string') summaries += payload.summary;
  }
  return [...streams.values(), summaries];
}

interface Artifact { readonly kind?: string; readonly candidate?: { readonly descriptor: { artifactId: string; byteSize: number; digest?: { value: string } };
  readonly source?: { bytes?: { utf8?: string } } } }

/** An artifact's size and digests describe the bytes it publishes (replaced ones included), so each is checked against them. */
function artifactFailures(label: string, outputs: readonly unknown[]): string[] {
  return (outputs as Artifact[]).flatMap((output) => {
    const text = output.kind === 'artifact' ? output.candidate?.source?.bytes?.utf8 : undefined;
    if (text === undefined) return [];
    const { artifactId, byteSize, digest } = output.candidate!.descriptor;
    const sha256 = createHash('sha256').update(text, 'utf8').digest('hex');
    const idDigest = /^claude-plan:[^:]+:\d+:([0-9a-f]{32})$/u.exec(artifactId)?.[1];
    return [
      ...(byteSize === Buffer.byteLength(text, 'utf8') ? [] : [`${label}: artifact byteSize ${byteSize} is not the ${Buffer.byteLength(text, 'utf8')} bytes it publishes`]),
      ...(!digest || digest.value === sha256 ? [] : [`${label}: artifact digest is not the digest of the bytes it publishes`]),
      ...(idDigest === undefined || sha256.startsWith(idDigest) ? [] : [`${label}: artifact id digest ${idDigest} is not derived from the bytes it publishes`]),
    ];
  });
}

type Pairs = readonly (readonly [planted: string, ordinary: string])[];

/** Every request choice's value, in publication order. */
function choiceValues(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) for (const entry of value) choiceValues(entry, found);
  else if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'options' && Array.isArray(entry)) {
        for (const option of entry as { value?: unknown }[]) if (typeof option?.value === 'string') found.push(option.value);
      }
      choiceValues(entry, found);
    }
  }
  return found;
}

/**
 * A request's choice values are provider-local (checklist item 6): where the planted run's local value (`option-<n>`, or a keyed hash of
 * a model-written label) differs from the ordinary run's, the ordinary value at the same position stands for it, wherever either is published.
 */
function localChoices(planted: unknown, ordinary: unknown): ReadonlySet<string> {
  const [left, right] = [choiceValues(planted), choiceValues(ordinary)];
  return new Set(left.flatMap((value, index) => (/^option-[0-9a-f]+$/u.test(value) && right[index] !== undefined && right[index] !== value
    ? [`${value}\0${right[index]}`] : [])));
}
const substitute = (text: string, pairs: Pairs, side: 0 | 1) => pairs.reduce((value, pair) => value.split(pair[side]).join(PLACEHOLDER), text);

/** The first difference once each run's planted value reads as the placeholder. */
function difference(planted: unknown, ordinary: unknown, path: string, pairs: Pairs, choices: ReadonlySet<string>): string | undefined {
  if (typeof planted === 'string' && typeof ordinary === 'string') {
    const left = substitute(planted, pairs, 0);
    const right = substitute(ordinary, pairs, 1);
    if (left === right || choices.has(`${planted}\0${ordinary}`)) return undefined;
    return `${path}: ${JSON.stringify(left).slice(0, 160)} vs ${JSON.stringify(right).slice(0, 160)}`;
  }
  if (Array.isArray(planted) && Array.isArray(ordinary)) {
    if (planted.length !== ordinary.length) return `${path}: ${planted.length} entries vs ${ordinary.length}`;
    const ordered = (left: readonly unknown[], right: readonly unknown[]) => {
      for (const [index, entry] of left.entries()) {
        const found = difference(entry, right[index], `${path}[${index}]`, pairs, choices);
        if (found) return found;
      }
      return undefined;
    };
    const found = ordered(planted, ordinary);
    // A list the provider orders by identifier may order the planted identifier and its twin differently.
    if (!found) return found;
    const sorted = (list: readonly unknown[], side: 0 | 1) => [...list].map((entry) => [substitute(JSON.stringify(entry), pairs, side), entry] as const)
      .sort(([a], [b]) => a.localeCompare(b)).map(([, entry]) => entry);
    return ordered(sorted(planted, 0), sorted(ordinary, 1)) ? found : undefined;
  }
  if (planted !== null && ordinary !== null && typeof planted === 'object' && typeof ordinary === 'object') {
    const keys = (value: object, side: 0 | 1) => Object.keys(value).map((key) => [substitute(key, pairs, side), key] as const);
    const left = new Map(keys(planted, 0));
    const right = new Map(keys(ordinary, 1));
    if ([...left.keys()].sort().join('\n') !== [...right.keys()].sort().join('\n')) {
      return `${path}: keys ${[...left.keys()].join(',').slice(0, 160)} vs ${[...right.keys()].join(',').slice(0, 160)}`;
    }
    for (const [key, original] of left) {
      const found = difference((planted as Record<string, unknown>)[original], (ordinary as Record<string, unknown>)[right.get(key)!], `${path}.${key}`, pairs, choices);
      if (found) return found;
    }
    return undefined;
  }
  // Measured over the published data: it moves by the placeholder's difference in length per replaced credential.
  const step = PLACEHOLDER.length - pairs[0]![0].length;
  if (typeof planted === 'number' && typeof ordinary === 'number' && SIZE_KEY.test(path)
    && (step === 0 ? planted === ordinary : (planted - ordinary) % step === 0)) return undefined;
  return Object.is(planted, ordinary) ? undefined : `${path}: ${JSON.stringify(planted)} vs ${JSON.stringify(ordinary)}`;
}

type Output = Readonly<{ kind?: string; event?: Readonly<{ type: string; payload: Readonly<{ itemId?: string; streamKind?: string; delta?: string }> }> }>;
const isDelta = (output: Output) => output?.kind === 'event' && output.event?.type === 'content.delta';

const streamOf = (output: Output) => (isDelta(output) ? `${output.event!.payload.itemId} ${output.event!.payload.streamKind}` : undefined);

/**
 * Each item stream's text, for each of its characters how many outputs outside that stream (other streams' deltas included) were
 * published before it, and how many before its item's `item.completed`.
 */
function streamPositions(outputs: readonly Output[]): Map<string, { text: string; positions: number[]; completedAt: number }> {
  const found = new Map<string, { text: string; positions: number[]; completedAt: number }>();
  for (const key of new Set(outputs.map(streamOf).filter((key): key is string => key !== undefined))) {
    const itemId = key.slice(0, key.lastIndexOf(' '));
    const stream = { text: '', positions: [] as number[], completedAt: -1 };
    let before = 0;
    for (const output of outputs) {
      if (streamOf(output) === key) {
        stream.text += output.event!.payload.delta!;
        stream.positions.push(...Array.from(output.event!.payload.delta!, () => before));
        continue;
      }
      if (stream.completedAt < 0 && output.event?.type === 'item.completed' && output.event.payload.itemId === itemId) stream.completedAt = before;
      before += 1;
    }
    found.set(key, stream);
  }
  return found;
}

/**
 * Whether `ordinary` publishes what `baseline` does but for text D56 holds: a run that may begin a protected value (a prefix of one
 * of `values`) is held until its item's own end, so it reaches the stream just before the item completes. Every other output is the
 * same and in the same order, each stream's text is the same, no character comes earlier against any output outside its stream, and
 * each stream's delayed text is one such run, published right before that item's `item.completed`.
 */
/** Outputs without the warning that protection is partial for configuration the provider cannot trace. */
const unwarned = (outputs: readonly Output[]) => outputs.filter((output) => {
  const event = (output as { kind?: string; event?: { type?: string; payload?: { code?: string } } });
  return !(event.kind === 'event' && event.event?.type === 'runtime.warning' && event.event.payload?.code === 'claude_code_configuration_untraced');
});

function delayedOnly(ordinary: readonly Output[], baseline: readonly Output[], values: readonly string[]): boolean {
  const others = (outputs: readonly Output[]) => JSON.stringify(comparable(outputs.filter((output) => !isDelta(output))));
  if (others(ordinary) !== others(baseline)) return false;
  const [late, early] = [streamPositions(ordinary), streamPositions(baseline)];
  if (late.size !== early.size) return false;
  for (const [key, stream] of early) {
    const held = late.get(key);
    if (!held || held.text !== stream.text) return false;
    const delayed = stream.positions.flatMap((position, at) => (held.positions[at]! > position ? [at] : []));
    if (stream.positions.some((position, at) => held.positions[at]! < position)) return false;
    if (delayed.length === 0) continue;
    if (delayed.at(-1)! - delayed[0]! + 1 !== delayed.length) return false;
    const run = stream.text.slice(delayed[0], delayed.at(-1)! + 1);
    if (!values.some((value) => value.startsWith(run))) return false;
    if (held.completedAt < 0 || delayed.some((at) => held.positions[at] !== held.completedAt)) return false;
  }
  return true;
}

/** The first top-level entry in which two runs differ, each side in full (bounded), so a failure names what was added or moved. */
function firstEntry(left: unknown, right: unknown): string {
  const [a, b] = [left as readonly unknown[], right as readonly unknown[]];
  const at = Array.from({ length: Math.max(a.length, b.length) }, (_, index) => index).find((index) => JSON.stringify(a[index]) !== JSON.stringify(b[index]));
  if (at === undefined) return '';
  const shown = (entry: unknown) => (entry === undefined ? 'nothing' : JSON.stringify(entry).slice(0, 400));
  return `; first differing entry ${at}: ${shown(a[at])} against ${shown(b[at])}`;
}

export interface CredentialRuns {
  /** The planted credential and its ordinary twin of the same length. */
  readonly credential: readonly [value: string, ordinary: string];
  /** Every value the route protects, the planted credential among them. */
  readonly protectedValues: readonly string[];
  readonly planted: ReplayResult;
  readonly ordinary: ReplayResult;
  readonly baseline: ReplayResult;
  /** Display-policy inputs during the planted run. */
  readonly callbacks: readonly string[];
  /** For a cut stream: the planted and ordinary prefixes that were streamed before the cut. */
  readonly prefixes?: readonly [planted: string, ordinary: string];
  /** For partial plants: each piece, its ordinary twin, and whether D56 replaces it (then it must never be published). */
  readonly partials?: readonly (readonly [planted: string, ordinary: string, replaced: boolean])[];
}

export function credentialFailures(label: string, runs: CredentialRuns): string[] {
  const { planted, ordinary, baseline } = runs;
  const timers = timerFailures(label, { planted, ordinary, 'credential-free': baseline });
  if (timers.length > 0) return timers;
  const failures: string[] = [];
  const [CREDENTIAL] = runs.credential;
  const published = withoutIdentifiers([planted.outputs, planted.returned, planted.requests, planted.diagnostics,
    planted.errors.map((error) => [(error as Error).name, (error as Error).message, (error as Error).stack])]);
  if (published.includes(CREDENTIAL)) failures.push(`${label}: credential published`);
  else if (withoutIdentifiers(comparable(planted.outputs)).includes(CREDENTIAL)) failures.push(`${label}: credential published across chunks`);
  else if (acrossBlocks(planted.outputs).some((text) => text.includes(CREDENTIAL))) failures.push(`${label}: credential assembled across blocks`);
  if (runs.callbacks.some((value) => value.includes(CREDENTIAL))) failures.push(`${label}: credential reached the display policy`);
  const joined = [published, withoutIdentifiers(comparable(planted.outputs)), ...acrossBlocks(planted.outputs), ...runs.callbacks];
  for (const [piece, , replaced] of runs.partials ?? []) {
    if (replaced && joined.some((text) => text.includes(piece))) failures.push(`${label}: a ${piece.length}-character piece of the key that D56 replaces was published`);
  }
  const pairs: Pairs = [runs.credential, ...(runs.prefixes ? [runs.prefixes] : []), ...(runs.partials ?? []).map(([piece, twin]) => [piece, twin] as const)];
  failures.push(...artifactFailures(label, planted.outputs));
  const [shown, twin] = [comparable([...planted.outputs, ...planted.returned]), comparable([...ordinary.outputs, ...ordinary.returned])];
  const outputs = difference(shown, twin, '', pairs, localChoices(shown, twin));
  if (outputs) failures.push(`${label}: public output differs from the ordinary run at ${outputs}${firstEntry(shown, twin)}`);
  // Against the credential-free run, the route may differ in one warning only: protection partial because Claude's macOS keychain may
  // serve the sign-in route (src/node/ambient.ts), which a route's own key stands in for. What the guard holds never decides it.
  const [usual, free] = [unwarned(ordinary.outputs as readonly Output[]), unwarned(baseline.outputs as readonly Output[])];
  const [left, right] = [JSON.stringify(comparable(usual)), JSON.stringify(comparable(free))];
  if (left !== right && !delayedOnly(usual, free, runs.protectedValues)) {
    const at = [...left].findIndex((character, index) => character !== right[index]);
    failures.push(`${label}: the guard altered ordinary output near ${JSON.stringify(left.slice(Math.max(0, at - 60), at + 60))}`
      + firstEntry(comparable(usual), comparable(free)));
  }
  const native = (text: string) => [runs.credential, ...(runs.partials ?? [])].reduce((value, [piece, twin]) => value.split(twin).join(piece), text);
  const replies = JSON.stringify(planted.replies) === native(JSON.stringify(ordinary.replies));
  if (!replies) failures.push(`${label}: the replies to Claude Code differ`);
  if (planted.requests.length !== baseline.requests.length) failures.push(`${label}: a prompt was withheld`);
  return failures;
}
