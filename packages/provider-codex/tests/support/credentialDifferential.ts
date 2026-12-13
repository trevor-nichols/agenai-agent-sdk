// ------------------------------------------------------------------------------------------------
//                credentialDifferential.ts - One position replayed with a credential and with an ordinary value, compared - Dependencies: displayPlanting
// ------------------------------------------------------------------------------------------------

import { carriedText, withPlantingInstance, type PlantingInstance, type PlantingInstanceInput } from './displayPlanting.js';
import { redactAgentProviderData } from '@agen-ai/agent-runtime';
import { codexRecord } from '../../src/node/protocol.js';
import { indexEvidenceIdentifiers, type EvidenceIdentities } from './recordedIdentifierSchema.js';

import { artifactSizeProblems, assembled, CLOCK_READING, DIGEST, isPolicyContext, snapshotProjectionProblems } from './credentialDifferentialStreams.js';

const REDACTED = '[REDACTED]';
const REFUSED = 'codex_credential_identity_refused';
/** Bounded data counts the bytes it holds, and `[REDACTED]` is shorter than the credential it replaces. */
const BYTE_COUNTS: ReadonlySet<string> = new Set(['dataBytes', 'originalDataBytes']);
const SNAPSHOT_TEXT = /\.evidence\.data\.(?:item|turn\.items\[\d+\])\.(?:text|aggregatedOutput|summary|content)$/u;
const SNAPSHOT_PARTS = /\.(?:summary|content)$/u;
const CATALOG_OPTIONS = /\.fields\[\d+\]\.options(?:\[\d+\]\.dependentOptions\[\d+\]\.options)?$/u;

/** D56 also governs a snapshot copy carried as source evidence. */
function expectedSnapshot(value: string, ordinary: string): string {
  for (let length = ordinary.length - 1; length * 2 >= ordinary.length && length > 0; length--) {
    if (value.endsWith(ordinary.slice(0, length))) return value.slice(0, -length) + REDACTED;
  }
  return value;
}

/** Everything one replay handed the application and wrote to Codex. */
export interface DifferentialRun {
  /** What the application's calls returned or threw, in order: bindings, outputs, request receipts, results and errors. */
  readonly published: readonly unknown[];
  /** Every value the instance handed an application callback, in order: the display policy's inputs, diagnostics, bindings. */
  readonly callbacks: readonly unknown[];
  readonly stderr: readonly string[];
  /** What the provider wrote to each Codex process, in the order the processes started. */
  readonly sent: readonly (readonly unknown[])[];
  readonly workingDirectory: string;
}

/** Replays `use` in an instance of its own, so its callbacks and stderr are its alone and in order; read after the instance closed. */
export async function replay(input: PlantingInstanceInput, use: (codex: PlantingInstance) => Promise<readonly unknown[]>): Promise<DifferentialRun> {
  let codex: PlantingInstance | undefined;
  const published = await withPlantingInstance(input, async (instance) => {
    codex = instance;
    return use(instance);
  });
  return {
    published, callbacks: codex!.callbacks, stderr: codex!.stderr,
    sent: codex!.processes.map((process) => process.sentMessages), workingDirectory: codex!.workingDirectory,
  };
}

export function isRefusal(value: unknown): boolean {
  return value instanceof Error && (value as Error & { reasonCode?: unknown }).reasonCode === REFUSED;
}

// ------------------------------------------------------------------------------------------------
//                Comparison
// ------------------------------------------------------------------------------------------------

interface Walk {
  readonly ordinary: string;
  readonly credential: string;
  readonly expectedDirectory: string;
  readonly actualDirectory: string;
  /** Digests and generated IDs of the ordinary run and the planted run, paired one to one. */
  readonly tokens: Map<string, string>;
  readonly paired: Map<string, string>;
  readonly problems: string[];
  readonly refused: string[];
}

function shown(value: string, directory: string): string {
  return value.replaceAll(directory, '/workspace').replace(CLOCK_READING, '<clock>');
}

function pair(walk: Walk, path: string, expected: string, actual: string): void {
  const known = walk.tokens.get(expected);
  const back = walk.paired.get(actual);
  if ((known !== undefined && known !== actual) || (back !== undefined && back !== expected)) {
    walk.problems.push(`${path}: ${actual} stands for ${back ?? 'another value'}, and ${expected} for ${known ?? 'another token'}`);
  }
  walk.tokens.set(expected, actual);
  walk.paired.set(actual, expected);
}

function text(walk: Walk, path: string, expected: string, actual: string, identity = false): void {
  const digests: [string[], string[]] = [[], []];
  const baseline = SNAPSHOT_TEXT.test(path) ? expectedSnapshot(expected, walk.ordinary) : expected;
  const [left, right] = [shown(baseline.split(walk.ordinary).join(identity ? walk.credential : REDACTED), walk.expectedDirectory), shown(actual, walk.actualDirectory)]
    .map((value, side) => value.replace(DIGEST, (digest) => { digests[side]!.push(digest); return '<digest>'; }));
  // A running projection may still be holding the end of the planted value. Its published
  // prefix is checked against its own stream below, independently of the other run's release.
  if (SNAPSHOT_TEXT.test(path) && baseline !== expected && left?.startsWith(right ?? '')) return;
  if (SNAPSHOT_TEXT.test(path) && expected !== actual && left?.startsWith(right ?? '') && walk.ordinary !== NOWHERE
    && [...Array(walk.ordinary.length)].some((_, index) => index > 0 && expected.endsWith(walk.ordinary.slice(0, index)))) return;
  if (left !== right) walk.problems.push(`${path}: expected ${JSON.stringify(left).slice(0, 300)}, published ${JSON.stringify(right).slice(0, 300)}`);
  else digests[0].forEach((digest, index) => pair(walk, path, digest, digests[1][index]!));
}

/** An error as the application reads it; of its stack, only the text, since frames depend on scheduling, not on values. */
function record(value: unknown): unknown {
  if (value instanceof Uint8Array) return Buffer.from(value).toString();
  if (!(value instanceof Error)) return value;
  const own = Object.fromEntries(Object.getOwnPropertyNames(value).map((key) => [key, (value as unknown as Record<string, unknown>)[key]]));
  const stack = typeof value.stack === 'string' ? value.stack.split('\n').filter((line) => !/^\s+at /u.test(line)).join('\n') : value.stack;
  return { ...own, name: value.name, message: value.message, stack };
}

const IDENTITY_FIELDS = new Set([
  'optionId', 'defaultOptionId', 'fieldKey', 'fieldId', 'requestId', 'itemId', 'turnId', 'conversationId', 'historyAnchor', 'sessionId', 'instanceId',
  'providerLoginId', 'targetItemId', 'poolId', 'windowId', 'collaborationId', 'parentCollaborationId',
  'rootCollaborationId', 'resourceId', 'artifactId', 'sourceTurnId', 'rootTurnId', 'callId', 'handle', 'digest',
  'requestKey', 'stepId', 'sha256', 'mediaType',
]);
const QUESTION_CONTEXT_IDS = new Set(['providerResponseId', 'requiredFieldIds', 'freeformFieldIds']);

const evidenceIdentities = (): EvidenceIdentities => ({ fields: new WeakMap(), propertyNames: new WeakMap() });

function identifier(path: string, owner: object, key: string, identities: EvidenceIdentities): boolean {
  if (path.includes('.evidence.data')) return identities.fields.get(owner)?.has(key) === true;
  if (path.endsWith('.requestContext.data')) return QUESTION_CONTEXT_IDS.has(key);
  if (/\.(?:data|structuredOutput|diagnostics|errorData)(?:\.|\[|$)/u.test(path)) return false;
  if (key === 'value' && 'algorithm' in owner) return true;
  if (key === 'currentValue') return 'fieldKind' in owner && owner.fieldKind === 'single_select';
  return IDENTITY_FIELDS.has(key);
}

/** Keep the independent leak scan over display data, including split text in array parts and error causes. */
export function displayData(value: unknown, path = 'published', identities = evidenceIdentities()): unknown {
  const data = record(value);
  if (Array.isArray(data)) return data.map((entry, index) => displayData(entry, `${path}[${index}]`, identities));
  if (data === null || typeof data !== 'object') return data;
  if ('evidence' in data) indexEvidenceIdentifiers(data as Readonly<Record<string, unknown>>, identities);
  return Object.fromEntries(Object.entries(data).filter(([key]) => !identifier(path, data, key, identities))
    .map(([key, child], index) => [identities.propertyNames.get(data)?.has(key) ? String(index) : key,
      displayData(child, `${path}.${key}`, identities)]));
}

function catalogOptionId(option: unknown): string | undefined {
  return (option as { optionId?: string } | null)?.optionId;
}

/** Catalog validators order options by their public identities. Pair those options before comparing their fields. */
function pairedCatalogOptions(walk: Walk, expected: readonly unknown[], actual: readonly unknown[]): readonly unknown[] {
  const remaining = [...actual];
  return expected.map((option) => {
    const id = catalogOptionId(option);
    const index = remaining.findIndex((entry) => {
      const other = catalogOptionId(entry);
      return other === id?.split(walk.ordinary).join(walk.credential);
    });
    return index < 0 ? undefined : remaining.splice(index, 1)[0];
  });
}

function compare(walk: Walk, path: string, expectedValue: unknown, actualValue: unknown, identity = false, identities = evidenceIdentities()): void {
  const [expected, actual] = [record(expectedValue), record(actualValue)];
  if (typeof expected === 'string' && typeof actual === 'string') return text(walk, path, expected, actual, identity);
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (SNAPSHOT_TEXT.test(path) && SNAPSHOT_PARTS.test(path)
      && expected.every((part) => typeof part === 'string') && actual.every((part) => typeof part === 'string')) {
      return text(walk, path, expected.join(''), actual.join(''));
    }
    const refusal = actual.findIndex((entry, index) => isRefusal(entry) && !isRefusal(expected[index]));
    if (refusal >= 0) walk.refused.push(`${path}[${refusal}]`);
    const length = refusal >= 0 ? refusal : Math.max(expected.length, actual.length);
    if (refusal < 0 && expected.length !== actual.length) walk.problems.push(`${path}: ${expected.length} values expected, ${actual.length} published`);
    const compared = CATALOG_OPTIONS.test(path) && refusal < 0 && expected.length === actual.length
      ? pairedCatalogOptions(walk, expected, actual) : actual;
    for (let index = 0; index < Math.min(length, expected.length, actual.length); index += 1) {
      const policy = expected[index + 1];
      const policyIdentity = path === 'callbacks' && isPolicyContext(policy) && (policy as { kind: string }).kind === 'identity';
      compare(walk, `${path}[${index}]`, expected[index], compared[index], identity || policyIdentity, identities);
    }
    return;
  }
  if (expected !== null && actual !== null && typeof expected === 'object' && typeof actual === 'object' && !Array.isArray(expected) && !Array.isArray(actual)) {
    if ('evidence' in expected) indexEvidenceIdentifiers(expected as Readonly<Record<string, unknown>>, identities);
    const [left, right] = [Object.keys(expected), Object.keys(actual)];
    if (left.length !== right.length) walk.problems.push(`${path}: keys ${JSON.stringify(left)} expected, ${JSON.stringify(right)} published`);
    left.forEach((key, index) => {
      const other = right[index];
      if (other === undefined) return;
      const schemaName = identities.propertyNames.get(expected)?.has(key);
      text(walk, `${path} key ${index}`, key, other, schemaName);
      const artifactSize = key === 'byteSize' && (path.endsWith('.candidate.descriptor') || path.endsWith('.event.payload.artifact'));
      if (BYTE_COUNTS.has(key) || artifactSize) return;
      // A form name stays verbatim even when the bounded evidence transport masks the value under that key.
      const carrierMask = schemaName && key !== other && codexRecord(redactAgentProviderData({ [other]: false }))[other] === REDACTED;
      const entry = carrierMask ? REDACTED : (expected as Record<string, unknown>)[key];
      compare(walk, `${path}.${key}`, entry, (actual as Record<string, unknown>)[other], identifier(path, expected, key, identities), identities);
    });
    return;
  }
  if (!Object.is(expected, actual)) walk.problems.push(`${path}: expected ${String(expected)}, published ${String(actual)}`);
}

/**
 * Whether a run without the credential still shows the placeholder, apart from bounded provider data, where
 * the runtime redacts values under keys that look sensitive: then it replaced an ordinary value.
 */
function placeholderIn(value: unknown, seen = new Set<unknown>()): boolean {
  const entry = record(value);
  if (typeof entry === 'string') return entry.includes(REDACTED);
  if (entry === null || typeof entry !== 'object' || seen.has(entry)) return false;
  seen.add(entry);
  if ((entry as { redacted?: unknown }).redacted === true && 'data' in entry) return false;
  return Object.entries(entry).some(([key, field]) => key.includes(REDACTED) || placeholderIn(field, seen));
}

function substituted(value: unknown, from: string, to: string): unknown {
  if (typeof value === 'string') return value.split(from).join(to);
  if (Array.isArray(value)) return value.map((entry) => substituted(entry, from, to));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [substituted(key, from, to), substituted(entry, from, to)]));
}

export interface Differences {
  readonly problems: readonly string[];
  /** Where the planted run published the content-free refusal while the ordinary run published normally. */
  readonly refused: readonly string[];
}

/**
 * The planted run against the ordinary one: what the application received must match once the placeholder
 * stands for the ordinary value, and what Codex received must match once the credential stands for it. Only
 * clock readings, the instance's directory, generated digests (paired one to one as tokens), exact native identities, byte counts of
 * bounded data, and, with `streams`, where streams were cut may differ. Codex's stderr is one stream, compared
 * whole. Past a refusal the runs part, so only what preceded it is compared.
 */
export function differences(
  ordinary: Readonly<{ run: DifferentialRun; value: string }>,
  planted: Readonly<{ run: DifferentialRun; value: string }>,
  options: Readonly<{ streams?: boolean }> = {},
): Differences {
  const walk: Walk = {
    ordinary: ordinary.value, credential: planted.value, expectedDirectory: ordinary.run.workingDirectory, actualDirectory: planted.run.workingDirectory,
    tokens: new Map(), paired: new Map(), problems: [], refused: [],
  };
  walk.problems.push(...artifactSizeProblems(ordinary.run.published), ...artifactSizeProblems(planted.run.published),
    ...snapshotProjectionProblems(ordinary.run.published), ...snapshotProjectionProblems(planted.run.published));
  if (placeholderIn([ordinary.run.published, ordinary.run.callbacks, ordinary.run.stderr])) walk.problems.push('the ordinary run shows the placeholder');
  if (carriedText([displayData(planted.run.published, 'published'), displayData(planted.run.callbacks, 'callbacks'), planted.run.stderr.join('')]).includes(planted.value)) {
    walk.problems.push('the planted value reached a public field or callback');
  }
  const [expected, actual] = [ordinary.run, planted.run].map((run) => options.streams
    ? assembled(run.published, run.callbacks)
    : [run.published, run.callbacks]) as [[unknown[], unknown[]], [unknown[], unknown[]]];
  compare(walk, 'published', expected[0], actual[0]);
  if (walk.refused.length > 0) {
    if (planted.run.published.some((output) => (output as { event?: { type?: unknown } } | null)?.event?.type === 'turn.completed')) {
      walk.problems.push('a refused turn was reported completed');
    }
    // The runs part at the refusal; nothing the planted run handed the application, callbacks included, may carry the credential.
    if (carriedText([planted.run.published, planted.run.callbacks, planted.run.stderr]).includes(planted.value)) {
      walk.problems.push('a refused run handed the application the credential');
    }
    return { problems: walk.problems, refused: walk.refused };
  }
  compare(walk, 'callbacks', expected[1], actual[1]);
  text(walk, 'stderr', ordinary.run.stderr.join(''), planted.run.stderr.join(''));
  // Processes the instance starts at once, a probe beside a session, may start in either order: each one's traffic must match.
  const [wrote, written] = [substituted(ordinary.run.sent, ordinary.value, planted.value), planted.run.sent]
    .map((sent, side) => JSON.stringify((sent as readonly unknown[]).map((messages) => JSON.stringify(messages)
      .replaceAll(side === 0 ? ordinary.run.workingDirectory : planted.run.workingDirectory, '/workspace')).sort()));
  if (wrote !== written) walk.problems.push(`sent: expected ${wrote!.slice(0, 600)}, written ${written!.slice(0, 600)}`);
  return { problems: walk.problems, refused: walk.refused };
}

/** A value no text holds, so a comparison against it substitutes nothing. */
const NOWHERE = '\u{10FFFF}nowhere';

/**
 * The planted run against a baseline that plays the same native traffic with no credential configured: where
 * no credential is whole in one native channel, the application and Codex receive exactly the same, apart from
 * where streams were cut.
 */
export function baselineDifferences(baseline: DifferentialRun, planted: DifferentialRun): Differences {
  return differences({ run: baseline, value: NOWHERE }, { run: planted, value: NOWHERE }, { streams: true });
}
