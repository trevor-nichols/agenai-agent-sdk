// ------------------------------------------------------------------------------------------------
//                mapperParityLeaves.ts - The strings and numbers a replay published, read as Codex recorded them - Dependencies: mapperMatrix, matrixCases
// ------------------------------------------------------------------------------------------------

import { UNKNOWN_FIELD, UNKNOWN_KIND, UNKNOWN_MARKER, UNKNOWN_VALUE } from './mapperMatrix.js';
import { changesClassification, type MatrixCase } from './matrixCases.js';

/** Evidence byte counts measure the raw message, which every change alters by construction; clock readings measure the run. */
const BOOKKEEPING = new Set(['dataBytes', 'originalDataBytes']);
const CLOCK_READING = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;
const UNKNOWN_MEMBER = JSON.stringify({ [UNKNOWN_FIELD]: { [`${UNKNOWN_MARKER}Nested`]: UNKNOWN_VALUE } }).slice(1, -1);

/** How many times each string and number appears at a path `fields` matches, apart from bookkeeping and clock readings. */
export function leafCounts(value: unknown, counts = new Map<string, number>(), fields?: RegExp, path = ''): Map<string, number> {
  const add = (leaf: string) => {
    if (fields === undefined || fields.test(path)) counts.set(leaf, (counts.get(leaf) ?? 0) + 1);
  };
  const at = (key: string | number) => path === '' ? String(key) : `${path}.${key}`;
  if (typeof value === 'string') {
    if (!CLOCK_READING.test(value)) add(`string ${value}`);
  } else if (typeof value === 'number') add(`number ${value}`);
  else if (Array.isArray(value)) value.forEach((entry, index) => leafCounts(entry, counts, fields, at(index)));
  else if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) if (!BOOKKEEPING.has(key)) leafCounts(entry, counts, fields, at(key));
  }
  return counts;
}

const ECHO = /syntheticUnknown(?:Value|Kind)/u;

/**
 * Text the changed replay published or wrote, read as Codex recorded it: each echo of the unknown value as
 * `original`, a value it replaced, and each verbatim echo of the added field left out.
 */
function asRecordedText(text: string, matrixCase: MatrixCase, original: unknown): string {
  if (matrixCase.position?.kind === 'object') {
    return [UNKNOWN_MEMBER, JSON.stringify(UNKNOWN_MEMBER).slice(1, -1)].reduce((read, member) =>
      read.replaceAll(`,${member}`, '').replaceAll(`${member},`, '').replaceAll(member, ''), text);
  }
  if (!changesClassification(matrixCase)) return text;
  return text.replaceAll(UNKNOWN_VALUE, String(original)).replaceAll(UNKNOWN_KIND, String(original));
}

/** Whether a serialized write or option of the changed replay reads as the recorded one, with any value the case replaced. */
export function readsAsRecordedJson(json: string, recorded: string, matrixCase: MatrixCase): boolean {
  return (matrixCase.originals ?? [undefined]).some((original) => {
    const echoes = changesClassification(matrixCase) ? json.replaceAll(new RegExp(`"${ECHO.source}"`, 'gu'), JSON.stringify(original)) : json;
    return asRecordedText(echoes, matrixCase, original) === recorded;
  });
}

/** The changed replay's leaves read as recorded, each echo of the unknown value counting as a replaced value the recorded replay published. */
export function asRecordedLeaves(changed: ReadonlyMap<string, number>, recorded: ReadonlyMap<string, number>, matrixCase: MatrixCase): Map<string, number> {
  const restored = new Map<string, number>();
  const add = (leaf: string, count: number) => restored.set(leaf, (restored.get(leaf) ?? 0) + count);
  const echoes = [...changed].filter(([leaf]) => changesClassification(matrixCase) && ECHO.test(leaf));
  for (const [leaf, count] of changed) if (!changesClassification(matrixCase) || !ECHO.test(leaf)) add(asRecordedText(leaf, matrixCase, undefined), count);
  for (const [leaf, count] of echoes) {
    let left = count;
    for (const original of matrixCase.originals ?? []) {
      const candidate = asRecordedText(leaf, matrixCase, original);
      const taken = Math.min(left, Math.max(0, (recorded.get(candidate) ?? 0) - (restored.get(candidate) ?? 0)));
      add(candidate, taken);
      left -= taken;
    }
    if (left > 0) add(leaf, left);
  }
  return restored;
}
