// ------------------------------------------------------------------------------------------------
//                coverageSelections.ts - Each group's default lane, specified apart from its selector (EP-20261201-001 D15)
// ------------------------------------------------------------------------------------------------
// For each restructured group, which of the old files' cells the default lane must run, each restated from its lane's
// documented rule. The rules take enumerations (each recording's positions, the route list, the shapes and the source
// contract) and the proven partitions (route and factor classes, matrix rules) as given, never a lane's own selection.
// A rule decides a planted case as a whole, so every run of it (the credential, its ordinary twin and the credential-free
// baseline) is kept or dropped together. G-K1's words come from what the recordings publish, so its cells, in both lanes, are
// computed from the texts each lane logged.

import { listClaudeCodeFixtures, loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { classes, factorClasses } from './credentialReplay.js';
import { interleavingShapes } from './credentialInterleaving.js';
import { expandedMap, matrixRule, shapes } from './credentialMatrixOracle.js';
import { expectedCredentialSources, type TestCredentialSource } from './credentialSourceContract.js';
import { positions } from './plant.js';
import { producible } from './program.js';
import { credentialOf, CREDENTIAL_ROUTES, LOCATIONS, SPLITS, type CredentialRoute } from './routes.js';
import { schemaContainers } from './schemaLiterals.js';

export type Line = Readonly<Record<string, unknown>>;
/** Whether the default lane runs a baseline cell; `evidence` holds what the lanes logged to compute their selection from. */
export type Selection = (line: Line) => boolean;

const at = <Entry>(list: readonly Entry[], entry: Entry) => list.indexOf(entry);
const named = (name: unknown) => [...classes.flat()].find((route) => route.name === name)!;
const factorOf = (route: CredentialRoute) => factorClasses.find((members) => members.includes(route))!;

/**
 * G-K1's default lane: a word is planted in a recording when a run of half a spelling of it (itself, or percent-encoded) is in
 * what it published, or is made only of hex digits and timestamp characters, which a replay's per-run ids and timestamps are
 * written in (the structure lane logs each recording's published texts; a recording without them keeps no planted cell).
 */
export function structureSelection(evidence: readonly Line[]): Selection {
  const texts = new Map(evidence.map((line) => [line.recording, line.texts as readonly string[]]));
  return (line) => {
    if (line.run === 'credential-free') return true;
    const published = texts.get(line.recording) ?? [];
    const word = String(line.word);
    return [word, encodeURIComponent(word)].some((spelling) => {
      const run = Math.ceil(spelling.length / 2);
      for (let start = 0; start + run <= spelling.length; start += 1) {
        const piece = spelling.slice(start, start + run);
        if (/^[0-9a-fTZ:.-]+$/u.test(piece) || published.some((text) => text.includes(piece))) return true;
      }
      return false;
    });
  };
}

/** Keys whose values the provider writes itself, and identifier paths, whose values G-K1's words are taken from. */
const PROTOCOL_KEYS = new Set(['type', 'itemKind', 'status', 'state', 'outcome', 'code', 'streamKind', 'changeKind', 'category', 'requestKind',
  'fieldKind', 'decision', 'kind', 'role', 'sensitivity', 'reason', 'persistence', 'trigger']);
const IDENTIFIERS = /(?:^|\.)(?:itemId|parentItemId|requestId|collaborationId|parentCollaborationId|rootCollaborationId|artifactId|fieldId|optionId|conversationId|historyAnchor|modelId)$/u;
type Published = { event?: { type?: string; payload?: { code?: string } } };

/** The protocol values and identifiers of a recording's published outputs, but its streamed text and its identifier refusals. */
function protocolTexts(outputs: readonly Published[]): string[] {
  const texts: string[] = [];
  const visit = (value: unknown, path: string): void => {
    if (Array.isArray(value)) for (const entry of value) visit(entry, path);
    else if (value !== null && typeof value === 'object') {
      for (const [key, entry] of Object.entries(value)) {
        if (typeof entry === 'string' && (PROTOCOL_KEYS.has(key) || IDENTIFIERS.test(`${path}.${key}`))) {
          texts.push(key === 'artifactId' ? entry.replace(/:[0-9a-f]{32}$/u, ':<digest>') : entry);
        }
        visit(entry, `${path}.${key}`);
      }
    }
  };
  for (const output of outputs) {
    const event = output.event;
    if (event?.type !== 'content.delta' && !(event?.type === 'runtime.warning' && event.payload?.code === 'claude_code_identifier_refused')) visit(output, '');
  }
  return texts;
}

/** Each recording's published outputs, as the structure lane logged them (its first text). */
export const publishedOutputs = (line: Line): Published[] => JSON.parse((line.texts as readonly string[])[0] ?? '[]') as Published[];

/**
 * G-K1's words, from what every recording published: the review's, and each protocol value or identifier (whole when at most 24
 * characters and no placeholder), each run of three or more letters in it, and `claude_code_` for one that starts so; sorted.
 */
export function structureWords(evidence: readonly Line[]): string[] {
  const words = new Set(['tool', 'call', 'command', 'completed', 'claude_code_', 'claude', 'started', 'running', 'item']);
  for (const text of evidence.flatMap((line) => protocolTexts(publishedOutputs(line)))) {
    if (text.length <= 24 && !text.includes('<')) words.add(text);
    for (const token of text.split(/[^A-Za-z]+/u)) if (token.length >= 3) words.add(token);
    if (text.startsWith('claude_code_')) words.add('claude_code_');
  }
  return [...words].sort();
}

/**
 * G-K1's cells in `lane`, from the texts it logged: each recording's credential-free run and its planted words. The exhaustive
 * lane plants every word in both routes; the default lane each word that reaches the recording, by the route of its place in the
 * sorted list (declared, then inherited, in turn).
 */
export function structureExpected(evidence: readonly Line[], lane: 'default' | 'exhaustive'): Line[] {
  const words = structureWords(evidence);
  const reaches = structureSelection(evidence);
  return [...new Set(evidence.map((line) => line.recording))].flatMap((recording) => [{ group: 'structure', recording, run: 'credential-free' },
    ...words.flatMap((word, index) => (lane === 'exhaustive' ? ['declared', 'inherited'] : [index % 2 === 1 ? 'inherited' : 'declared'])
      .map((mode) => ({ group: 'structure', recording, word, mode, run: 'planted' })).filter((line) => lane === 'exhaustive' || reaches(line)))]);
}

/** G-K2: every shape on each rule's first source (in the contract's order); elsewhere the padded and escaped shapes, and substitution. */
export function matrixSelection(): Selection {
  const sources = Object.keys(expectedCredentialSources) as TestCredentialSource[];
  const first = new Map<string, TestCredentialSource>();
  for (const source of sources.filter((entry) => entry !== 'key.unlocked')) if (!first.has(matrixRule(source))) first.set(matrixRule(source), source);
  const substitutes = new Set(shapes.filter((shape) => shape.substitute === true).map((shape) => shape.name));
  return (line) => {
    const source = line.source as TestCredentialSource;
    return first.get(matrixRule(source)) === source || line.shape === 'padded' || line.shape === 'escaped token'
      || (substitutes.has(String(line.shape)) && expandedMap.has(source));
  };
}

/**
 * G-K3: partial pieces and message splits whole; the sweep once per position and location, the route classes in turn, plus every
 * cell of a route outside its route class's largest factor class, and a recording with fewer positions than locations whole; the
 * stream and key cells once per factor class, the class's routes in turn across cells and recordings.
 */
export function replaySelection(): Selection {
  const order = listClaudeCodeFixtures();
  const containers = schemaContainers();
  const half = (route: CredentialRoute) => Math.ceil(credentialOf(route)[0].length / 2);
  if (factorClasses.some((members) => members.some((route) => half(route) !== half(members[0]!)))) {
    throw new Error('a factor class mixes half-value thresholds, so one route cannot stand for the others');
  }
  const labels = new Map(order.map((name) => {
    const fixture = producible(loadClaudeCodeFixture(name));
    return [name, [...positions(fixture, containers, false), ...positions(fixture, containers, true)].map((position) => position.label)] as const;
  }));
  const common = classes.map((members) => factorClasses.filter((factor) => factor.some((route) => members.includes(route)))
    .reduce((largest, factor) => (factor.length > largest.length ? factor : largest)));
  const distinct = (route: CredentialRoute) => !common.some((factor) => factor.includes(route));
  const turn = (route: CredentialRoute, recording: unknown, cells: number, cell: number) => {
    const members = factorOf(route);
    return members[(at(order, String(recording)) * cells + cell) % members.length] === route;
  };
  return (line) => {
    const route = named(line.route);
    switch (line.kind) {
      case 'partial': case 'message': return true;
      case 'sweep': {
        const list = labels.get(String(line.recording))!;
        return list.length < LOCATIONS.length || distinct(route)
          || line.class === (at(list, String(line.position)) + at(LOCATIONS, line.location as never)) % classes.length;
      }
      case 'stream': return turn(route, line.recording, LOCATIONS.length * SPLITS.length,
        at(LOCATIONS, line.location as never) * SPLITS.length + at(SPLITS, line.split as never));
      case 'key': return turn(route, line.recording, LOCATIONS.length, at(LOCATIONS, line.location as never));
      default: throw new Error(`a replay cell of kind ${String(line.kind)}`);
    }
  };
}

/** C4: each shape takes, from each factor class's routes among the 41-character ones, its share in turn (enough that every route runs). */
export function interleavingSelection(): Selection {
  return (line) => {
    const members = factorOf(named(line.route)).filter((route) => CREDENTIAL_ROUTES.includes(route));
    const share = Math.ceil(members.length / interleavingShapes.length);
    const shape = at(interleavingShapes, String(line.shape));
    return Array.from({ length: share }, (_, step) => members[(shape * share + step) % members.length]).includes(named(line.route));
  };
}

/** C4 blanks: the test's routes (every credential route, then two header routes) in order, each with the next of three blank values. */
export function blankSelection(): Selection {
  const order = [...CREDENTIAL_ROUTES.map((route) => route.name), 'ANTHROPIC_CUSTOM_HEADERS x-api-key', 'MCP headers'];
  const blanks = [' ', '\t ', '   '];
  return (line) => blanks[at(order, String(line.route)) % blanks.length] === line.blank;
}

/** C5: each digit count's first and last port, the default ports and their neighbours, and every thirteenth port with its leading zero. */
export function portSelection(): Selection {
  const bounds = new Set([1, 9, 10, 99, 100, 999, 1000, 9999, 10_000, 65_535, 79, 80, 81, 442, 443, 444]);
  return (line) => {
    const written = String(line.written);
    const port = Number(written);
    return port % 13 === 0 || (bounds.has(port) && written === String(port));
  };
}
