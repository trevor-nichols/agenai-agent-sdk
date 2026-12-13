// ------------------------------------------------------------------------------------------------
//                plantingRecording.ts - A value planted at the start, middle and end of recorded strings, streamed in chunks - Node test support
// ------------------------------------------------------------------------------------------------

import type { OpenCodeRecordedEvent } from '../../src/testing/index.js';
import { plantStrings } from './planting.js';

export const LOCATIONS = ['start', 'middle', 'end'] as const;
/** A replay's turn of the locations: replays 0, 1 and 2 together put every string's value at each location once. */
export type LocationTurn = 0 | 1 | 2;
/** How many strings got the value at their start, middle and end. */
export type PlantedPositions = readonly [start: number, middle: number, end: number];

/** A harness's own temporary directory name, random per replay (`mkdtemp`): `agen-ai-opencode-`, a kind (`attach-`), six characters. */
const HARNESS_DIRECTORY = /agen-ai-opencode-(?:[a-z]+-)?[A-Za-z0-9]{6}(?![A-Za-z0-9])/gu;

/**
 * Chosen by the value itself and the replay's turn, so every reference to an identifier names the same planted
 * identifier, and with the planted value and the replay's random directory name left out, so a string is placed alike
 * in every run of one turn whichever value it plants. One copy per string: three would push a bounded field (a 120
 * character title) past its bound in the ordinary run alone, since the placeholder is shorter than the value.
 */
function locationOf(chars: readonly string[], planted: string, turn: LocationTurn): (typeof LOCATIONS)[number] {
  const stable = chars.join('').split(planted).join('').replace(HARNESS_DIRECTORY, 'agen-ai-opencode-');
  return LOCATIONS[([...stable].reduce((sum, char) => sum + char.codePointAt(0)!, 0) + turn) % LOCATIONS.length]!;
}

/**
 * A URL's scheme, host and the slash that starts its path: a value planted at the start of a URL starts its path (or,
 * with no path, ends the URL), so the URL stays one in every run: a placeholder in a host is no host.
 */
const URL_HEAD = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(\/?)/iu;
/** OpenCode's id prefix (`ses_`, `msg_`, `per_`...), which its document declares (`^ses`): a value planted at an id's start follows it. */
const ID_PREFIX = /^[a-z]{2,5}_(?=[A-Za-z0-9])/u;

function startOf(value: string, chars: readonly string[]): number {
  const head = URL_HEAD.exec(value);
  if (head) return head[1] ? [...head[0]].length : chars.length;
  return ID_PREFIX.exec(value)?.[0].length ?? 0;
}

function insert(value: string, planted: string, turn: LocationTurn): Readonly<{ text: string; location: (typeof LOCATIONS)[number] }> {
  const chars = [...value];
  const location = locationOf(chars, planted, turn);
  const start = startOf(value, chars);
  const at = location === 'start' ? start : location === 'end' ? chars.length : start + Math.floor((chars.length - start) / 2);
  return { text: [...chars.slice(0, at), planted, ...chars.slice(at)].join(''), location };
}

export interface Planter {
  readonly value: string;
  /** `value` with the planted value at the location its text and the replay's turn select; counted. */
  readonly place: (value: string) => string;
  /** Where `place` puts it, uncounted: for a gate that names a planted request id. */
  readonly placed: (value: string) => string;
  readonly positions: () => PlantedPositions;
}

export function createPlanter(planted: string, turn: LocationTurn = 0): Planter {
  const counts = { start: 0, middle: 0, end: 0 };
  return {
    value: planted,
    // A string that already carries the value whole is left as it is: planting inside it would split that copy.
    place(value) {
      if (value.includes(planted)) return value;
      const { text, location } = insert(value, planted, turn);
      counts[location] += 1;
      return text;
    },
    placed: (value) => value.includes(planted) ? value : insert(value, planted, turn).text,
    positions: () => [counts.start, counts.middle, counts.end],
  };
}

/** `positions` of turn 0 as turn `turn` places them: each string moves one location on per turn. */
export const turnedPositions = ([start, middle, end]: PlantedPositions, turn: LocationTurn): PlantedPositions =>
  turn === 0 ? [start, middle, end] : turn === 1 ? [end, start, middle] : [middle, end, start];

type Recording = readonly OpenCodeRecordedEvent[];
const STREAMED = /^session\.(text|reasoning|compaction)\.(delta|ended)$/u;
/** Gates that name the request the provider answers; the planted request id names it. */
const REQUEST_GATE = /^(permission|form):(.+)$/u;

/**
 * Plants the planter's value in every string field of every event, its identifiers included, except the event's own
 * type, the strings `kept` names (the bound session's id, which must round-trip) and the keys `skip` names, each at the
 * location the planter's turn selects. Each streamed part (a message's text or reasoning, a compaction) carries it whole
 * in one chunk and cut into three chunks at its start, its middle and its end, every turn, and its ended text is the
 * chunks joined, as OpenCode reports it; a part that ended with no deltas has its text planted like any string.
 * `streams` is how many parts carry it in deltas.
 */
export function plantRecording(recording: Recording, skip: ReadonlySet<string>, planter: Planter,
  kept: ReadonlySet<string>): Readonly<{ events: Recording; streams: number }> {
  const streamedKey = (key: string) => !skip.has(key) && key !== 'delta' && key !== 'text';
  const events = recording.map((entry) => {
    if (!entry.event) return entry;
    const gate = entry.gate ? REQUEST_GATE.exec(entry.gate) : null;
    return { ...entry, ...(gate ? { gate: `${gate[1]}:${planter.placed(gate[2]!)}` } : {}),
      event: { ...entry.event, ...(typeof entry.event.id === 'string' ? { id: planter.place(entry.event.id) } : {}),
        data: plantStrings(entry.event.data, STREAMED.test(entry.event.type) ? streamedKey : (key) => !skip.has(key), '', planter.place,
          kept) as Record<string, unknown> } };
  });
  return splitStreamed(events, planter);
}

/** The planted value cut in three where the part's `location`th copy is cut: a different place for every part and location. */
function pieces(planted: string, part: number, location: number): readonly string[] {
  const first = 1 + ((part * 7 + location * 5) % 12);
  const second = first + 1 + ((part * 5 + location * 3) % 12);
  return [planted.slice(0, first), planted.slice(first, second), planted.slice(second)];
}

/**
 * A part's deltas, each as its chunks: `planted` cut in three at the part's start, its middle and its end, and whole at
 * a quarter of its text. A copy inserted inside a delta adds chunk boundaries to that delta alone.
 */
export function plantPart(deltas: readonly string[], planted: string, part: number): string[][] {
  const texts = deltas.map((delta) => [...delta]);
  const total = texts.reduce((sum, chars) => sum + chars.length, 0);
  const locate = (offset: number): readonly [number, number] => {
    let at = 0;
    while (at < texts.length - 1 && offset > texts[at]!.length) offset -= texts[at++]!.length;
    return [at, offset];
  };
  const insertions: readonly (readonly [number, readonly string[]])[] = [[0, pieces(planted, part, 0)], [Math.floor(total / 4), [planted]],
    [Math.floor(total / 2), pieces(planted, part, 1)], [total, pieces(planted, part, 2)]];
  const byDelta = texts.map((): { offset: number; pieces: readonly string[] }[] => []);
  for (const [offset, inserted] of insertions) {
    const [at, local] = locate(offset);
    byDelta[at]!.push({ offset: local, pieces: inserted });
  }
  return texts.map((chars, index) => {
    const chunks = [''];
    let cursor = 0;
    for (const { offset, pieces: inserted } of byDelta[index]!.sort((a, b) => a.offset - b.offset)) {
      chunks[chunks.length - 1] += chars.slice(cursor, offset).join('');
      cursor = offset;
      inserted.forEach((piece, position) => { if (position === 0) chunks[chunks.length - 1] += piece; else chunks.push(piece); });
    }
    chunks[chunks.length - 1] += chars.slice(cursor).join('');
    return chunks;
  });
}

function splitStreamed(events: Recording, planter: Planter): Readonly<{ events: Recording; streams: number }> {
  const parts = new Map<string, number[]>();
  const partOf = new Map<number, string>();
  let compactions = 0;
  events.forEach((entry, index) => {
    const match = entry.event ? STREAMED.exec(entry.event.type) : null;
    if (!match) return;
    const data = entry.event!.data;
    const part = match[1] === 'compaction' ? `${String(data.sessionID)}:compaction:${compactions}`
      : `${String(data.assistantMessageID)}:${match[1]}:${String(data.ordinal ?? 0)}`;
    partOf.set(index, part);
    if (match[2] === 'delta') parts.set(part, [...(parts.get(part) ?? []), index]);
    else if (match[1] === 'compaction') compactions += 1;
  });
  const field = (entry: OpenCodeRecordedEvent) => (entry.event.type.startsWith('session.compaction.') ? 'text' : 'delta');
  const chunks = new Map<number, string[]>();
  const joined = new Map<string, string>();
  [...parts].forEach(([part, indices], ordinal) => {
    const deltas = plantPart(indices.map((index) => String(events[index]!.event.data[field(events[index]!)] ?? '')), planter.value, ordinal);
    indices.forEach((index, position) => chunks.set(index, deltas[position]!));
    joined.set(part, deltas.flat().join(''));
  });
  const replaced = events.flatMap((entry, index): OpenCodeRecordedEvent[] => {
    const part = partOf.get(index);
    if (part === undefined) return [entry];
    const own = chunks.get(index);
    if (own) {
      return own.map((text, chunk) => ({ ...entry, event: { ...entry.event, ...(chunk && entry.event.id ? { id: `${entry.event.id}~${chunk}` } : {}),
        data: { ...entry.event.data, [field(entry)]: text } } }));
    }
    const ended = entry.event.data.text;
    if (typeof ended !== 'string') return [entry];
    return [{ ...entry, event: { ...entry.event, data: { ...entry.event.data, text: joined.get(part) ?? planter.place(ended) } } }];
  });
  return { events: replaced, streams: parts.size };
}
