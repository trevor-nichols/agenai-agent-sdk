import { openCodeJsonParsed, openCodeJsonSpelling } from './ambient/json.js';
import type { OpenCodeConfigurationJson } from './configurationDocuments.js';
import type { openCodeConfigurationStrings } from './configurationJsonStrings.js';
import type { OpenCodeReferencePosition, OpenCodeSubstitution } from './configurationWalk.js';
import { openCodeProjectOrigin, type OpenCodeValueSpan, type OpenCodeWrittenRange } from './credentialValue.js';

export type OpenCodeBinding = Pick<OpenCodeSubstitution, 'kind' | 'name'>;
export type OpenCodeTextEdit = Readonly<{
  start: number;
  end: number;
  length: number;
  binding: OpenCodeBinding;
  values: readonly string[];
  fileText?: string;
  untraced?: boolean;
  unread?: boolean;
}>;
type Span = OpenCodeValueSpan;
type MappedEdit = Readonly<{ span: Span; edit: OpenCodeTextEdit }>;
type Piece = Readonly<{ span: Span; source: Span; replacement?: MappedEdit }>;
export type OpenCodeEvaluatedString = Readonly<{
  position: OpenCodeReferencePosition;
  template: string;
  value: string;
  ranges: readonly OpenCodeWrittenRange[];
  inputs: readonly Readonly<{ span: Span; binding: OpenCodeBinding }>[];
}>;

/** Map ranges in one pass's output back to its input, retaining zero-width substitutions. */
function reversePass(edits: readonly OpenCodeTextEdit[]) {
  let delta = 0;
  const mapped = edits.map((edit): MappedEdit => {
    const start = edit.start + delta;
    delta += edit.length - (edit.end - edit.start);
    return { span: [start, start + edit.length], edit };
  });
  return ([start, end]: Span): Piece[] => {
    let first = 0;
    let last = mapped.length;
    while (first < last) {
      const middle = (first + last) >>> 1;
      if (mapped[middle]!.span[1] < start) first = middle + 1;
      else last = middle;
    }
    const before = mapped[first - 1];
    let shift = before ? before.span[1] - before.edit.end : 0;
    let cursor = start;
    const pieces: Piece[] = [];
    for (let index = first; index < mapped.length; index += 1) {
      const replacement = mapped[index]!;
      const { span: [from, to], edit } = replacement;
      if (from > end) break;
      if (cursor < from) {
        pieces.push({ span: [cursor, from], source: [cursor - shift, from - shift] });
      }
      const low = Math.max(start, from);
      const high = Math.min(end, to);
      if (low < high || from === to) pieces.push({ span: [low, high], source: [edit.start, edit.end], replacement });
      cursor = Math.max(cursor, high);
      shift = to - edit.end;
    }
    if (cursor < end) pieces.push({ span: [cursor, end], source: [cursor - shift, end - shift] });
    // Between two empty quotes there may be no pieces, but their authored offset is still defined.
    if (!pieces.length) pieces.push({ span: [start, end], source: [start - shift, end - shift] });
    return pieces;
  };
}

const extent = (pieces: readonly Piece[]): Span => [pieces[0]!.source[0], pieces.at(-1)!.source[1]];

function decodedOffsets(raw: string, value: string) {
  const offsets = openCodeJsonSpelling(raw, value)?.offsets;
  const lookup = offsets && new Map(offsets.map((offset, index) => [offset, index]));
  return (offset: number) => lookup ? lookup.get(offset) : offset;
}

/** Project accepted token boundaries through both text passes. Every consumer shares the same authored spans. */
export function openCodeTraceTextEdits(source: string, tokens: ReturnType<typeof openCodeConfigurationStrings>,
  envEdits: readonly OpenCodeTextEdit[], fileEdits: readonly OpenCodeTextEdit[],
  observe: (position: OpenCodeReferencePosition, edit: OpenCodeTextEdit) => void) {
  const { literals } = tokens;
  const strings: OpenCodeEvaluatedString[] = [];
  if (!envEdits.length && !fileEdits.length) return { strings, literals: literals.map(({ raw }) => raw) };
  const fromEnv = reversePass(envEdits);
  const fromFiles = reversePass(fileEdits);
  const positions = new Map(tokens.strings.map(({ offset, position }) => [offset, position]));
  const authored: string[] = [];
  for (const { offset, raw } of literals) {
    const start = offset + 1;
    const end = start + raw.length;
    const body = fromFiles([start, end]).flatMap((piece): Piece[] => {
      // A file's name is resolved against the environment pass, but its bytes are supplied by the file alone.
      if (piece.replacement) return [{ ...piece, source: extent(fromEnv(piece.source)) }];
      const shift = piece.span[0] - piece.source[0];
      return fromEnv(piece.source).map((prior) => ({ ...prior, span: [prior.span[0] + shift, prior.span[1] + shift] }));
    });
    const original = source.slice(...extent(body));
    const decodedOriginal = openCodeJsonParsed(`"${original}"`);
    if (typeof decodedOriginal === 'string') authored.push(original);
    const position = positions.get(offset);
    if (!position || body.every(({ replacement }) => !replacement)) continue;
    const value = JSON.parse(`"${raw}"`) as string;
    const template = typeof decodedOriginal === 'string' ? decodedOriginal : original;
    const valueSpelling = openCodeJsonSpelling(raw, value);
    const valueIndex = decodedOffsets(raw, value);
    const writtenIndex = typeof decodedOriginal === 'string' ? decodedOffsets(original, decodedOriginal) : undefined;
    const ranges: OpenCodeWrittenRange[] = [];
    const inputs: OpenCodeEvaluatedString['inputs'][number][] = [];
    for (const { span, source, replacement } of body) {
      const from = span[0] - start;
      const to = span[1] - start;
      const effectiveFrom = valueIndex(from);
      const effectiveTo = valueIndex(to);
      if (replacement) {
        const { edit } = replacement;
        if (to - from === edit.length) observe(position, edit);
        else {
          const part = raw.slice(from, to);
          const decoded = effectiveFrom === undefined || effectiveTo === undefined ? undefined : value.slice(effectiveFrom, effectiveTo);
          observe(position, { ...edit, values: decoded === undefined || decoded === part ? [part] : [part, decoded],
            untraced: decoded === undefined, fileText: undefined });
        }
        const origin = openCodeProjectOrigin([[from, to]], 0, raw.length, valueSpelling);
        if (origin?.[0]) inputs.push({ span: origin[0], binding: edit.binding });
      } else if (writtenIndex && from < to) {
        const writtenStart = writtenIndex(source[0] - body[0]!.source[0]);
        if (effectiveFrom !== undefined && effectiveTo !== undefined && writtenStart !== undefined) {
          ranges.push({ span: [effectiveFrom, effectiveTo], writtenStart });
        }
      }
    }
    if (position.site) continue;
    strings.push({ position, template, value, ranges, inputs });
  }
  return { strings, literals: authored };
}

/** A template view has the accepted paths and the authored spelling of each mapped string value. */
export function openCodeWrittenConfiguration(resolved: OpenCodeConfigurationJson, strings: readonly OpenCodeEvaluatedString[]) {
  if (strings.every(({ template, value }) => template === value)) return resolved;
  const templates = structuredClone(resolved);
  for (const { position: { path }, template, value } of strings) {
    if (template === value) continue;
    let object = templates as Record<string | number, unknown>;
    for (const member of path.slice(0, -1)) object = object[member] as Record<string | number, unknown>;
    object[path.at(-1)!] = template;
  }
  return templates;
}
