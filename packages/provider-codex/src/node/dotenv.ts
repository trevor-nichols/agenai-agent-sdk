// ------------------------------------------------------------------------------------------------
//                dotenv.ts - The variables Codex loads from CODEX_HOME/.env into its own environment - Dependencies: none
// ------------------------------------------------------------------------------------------------

import { rustIsSpace, rustTrim, rustTrimStart } from './rustStrings.js';
import { codexDotenvText, codexCredentialEnvironment, type CodexSpellingSource } from './credentialSpellings.js';

type Env = Readonly<Record<string, string | undefined>>;

/** Kept off the enumerable environment so provenance never becomes a variable Codex could see. */
export const CODEX_DOTENV_ASSIGNMENTS = Symbol('Codex dotenv assignments');
export type CodexDotenvSpan = Readonly<{ start: number; end: number }>;
type Substitution = CodexDotenvSpan & Readonly<{ assignment: CodexDotenvAssignment }>;
export interface CodexDotenvAssignment {
  readonly source: CodexSpellingSource;
  readonly substitutions: readonly Substitution[];
}

export type CodexDotenvEnvironment = Readonly<Record<string, string>> & {
  readonly [CODEX_DOTENV_ASSIGNMENTS]?: ReadonlyMap<string, CodexDotenvAssignment>;
};

/** The parts of substitutions contributing bytes to the admitted field, in the assignment that supplied them. */
export function* codexDotenvParts(assignment: CodexDotenvAssignment, field: CodexDotenvSpan) {
  const pending = [{ offset: 0, substitutions: assignment.substitutions }];
  while (pending.length > 0) {
    const { offset, substitutions } = pending.pop()!;
    let first = 0;
    let past = substitutions.length;
    while (first < past) {
      const middle = Math.floor((first + past) / 2);
      if (offset + substitutions[middle]!.end <= field.start) first = middle + 1;
      else past = middle;
    }
    for (let index = first; index < substitutions.length; index += 1) {
      const substitution = substitutions[index]!;
      const start = offset + substitution.start;
      if (start >= field.end) break;
      const end = offset + substitution.end;
      yield { source: substitution.assignment.source,
        span: { start: Math.max(start, field.start) - start, end: Math.min(end, field.end) - start } };
      if (substitution.assignment.substitutions.length > 0) pending.push({ offset: start, substitutions: substitution.assignment.substitutions });
    }
  }
}

/** Codex refuses a `.env` entry that would create or change a variable of its own. */
const CODEX_PREFIX = 'CODEX_';

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const BOM = [0xef, 0xbb, 0xbf];


/** Each physical line as `read_line` reads it, undefined for one that is not UTF-8. */
function physicalLines(bytes: Uint8Array): (string | undefined)[] {
  const start = BOM.every((byte, index) => bytes[index] === byte) ? BOM.length : 0;
  const lines: (string | undefined)[] = [];
  for (let at = start; at < bytes.length;) {
    const newline = bytes.indexOf(0x0a, at);
    const end = newline < 0 ? bytes.length : newline + 1;
    try {
      lines.push(UTF8.decode(bytes.subarray(at, end)));
    } catch {
      lines.push(undefined);
    }
    at = end;
  }
  return lines;
}

/**
 * dotenvy's logical lines: a quoted value may run over several physical lines, a `#` line is skipped, and a physical
 * line that is not UTF-8 is consumed with the logical line it was part of, as Codex skips that read error and goes on.
 */
function logicalLines(bytes: Uint8Array): string[] {
  const lines: string[] = [];
  let buffer = '';
  let state: 'complete' | 'space' | 'escape' | 'weak' | 'weakEscape' | 'strong' | 'strongEscape' = 'complete';
  for (const physical of physicalLines(bytes)) {
    if (physical === undefined) {
      buffer = '';
      state = 'complete';
      continue;
    }
    if (buffer === '' && rustTrimStart(physical).startsWith('#')) continue;
    let comment = -1;
    for (const [index, character] of [...physical].entries()) {
      if (state === 'space' && character === '#') { comment = index; break; }
      if (state === 'escape') state = 'complete';
      else if (state === 'weakEscape') state = 'weak';
      else if (state === 'strongEscape') state = 'strong';
      else if (state === 'weak') state = character === '\\' ? 'weakEscape' : character === '"' ? 'complete' : 'weak';
      else if (state === 'strong') state = character === '\\' ? 'strongEscape' : character === '\'' ? 'complete' : 'strong';
      else if (character === '\\') state = 'escape';
      else if (character === '"') state = 'weak';
      else if (character === '\'') state = 'strong';
      else state = rustIsSpace(character) && character !== '\n' && character !== '\r' ? 'space' : 'complete';
    }
    if (comment >= 0) {
      lines.push(buffer + [...physical].slice(0, comment).join(''));
      buffer = '';
      state = 'complete';
    } else if (state === 'complete' || state === 'space') {
      lines.push((buffer + physical).replace(/\r?\n$/u, ''));
      buffer = '';
      state = 'complete';
    } else buffer += physical;
  }
  return lines;
}

/** One dotenvy value: quotes, escapes, a trailing comment, and `$NAME` and `${NAME}` substitution. */
function parseValue(input: string, lookup: (name: string, start: number) => string): CodexSpellingSource | undefined {
  let output = '';
  const offsets: (CodexDotenvSpan | undefined)[] = [];
  let [strong, weak, escaped, ending] = [false, false, false, false];
  let mode: 'none' | 'block' | 'escapedBlock' = 'none';
  let name = '';
  let end = 0;
  let escapeStart = 0;
  const append = (text: string, span?: CodexDotenvSpan) => {
    output += text;
    for (let index = 0; index < text.length; index += 1) offsets.push(span);
  };
  const substitute = () => {
    if (name !== '') append(lookup(name, output.length));
    name = '';
  };
  for (const character of input) {
    const start = end;
    end += character.length;
    const span = { start, end };
    if (ending) {
      if (character === ' ' || character === '\t') continue;
      if (character === '#') break;
      return undefined;
    } else if (escaped) {
      if (['\\', "'", '"', ' ', '$'].includes(character)) append(character, { start: escapeStart, end });
      else if (character === 'n') append('\n', { start: escapeStart, end });
      else return undefined;
      escaped = false;
    } else if (strong) {
      if (character === "'") strong = false;
      else append(character, span);
    } else if (mode !== 'none') {
      if (/\p{L}|\p{N}/u.test(character) && !(mode === 'escapedBlock' && character === '}')) name += character;
      else if (mode === 'block') {
        if (character === '{' && name === '') mode = 'escapedBlock';
        else {
          substitute();
          if (character === '$') mode = 'block';
          else { mode = 'none'; append(character, span); }
        }
      } else if (character === '}') { mode = 'none'; substitute(); } else name += character;
    } else if (character === '$') mode = 'block';
    else if (weak) {
      if (character === '"') weak = false;
      else if (character === '\\') { escaped = true; escapeStart = start; }
      else append(character, span);
    } else if (character === "'") strong = true;
    else if (character === '"') weak = true;
    else if (character === '\\') { escaped = true; escapeStart = start; }
    else if (character === ' ' || character === '\t') ending = true;
    else append(character, span);
  }
  if (mode === 'escapedBlock' || strong || weak) return undefined;
  substitute();
  return codexDotenvText('dotenvAssignment', output, input, offsets);
}

/**
 * The entries Codex 0.167.2 sets from `CODEX_HOME/.env` before it starts, overriding its environment: dotenvy 0.15.7's
 * syntax (`export`, quotes, escapes, comments, substitution from the environment as set so far), a line it cannot
 * parse skipped, and every name starting with `CODEX_`, in any case, refused.
 */
export function parseCodexDotenv(file: Uint8Array | string, env: Env): CodexDotenvEnvironment {
  const entries: Record<string, string> = {};
  const assignments = new Map<string, CodexDotenvAssignment>();
  const accepted = new Map<string, CodexDotenvAssignment>();
  Object.defineProperty(entries, CODEX_DOTENV_ASSIGNMENTS, { value: accepted });
  for (const raw of logicalLines(typeof file === 'string' ? Buffer.from(file, 'utf8') : file)) {
    let line = rustTrim(raw).text;
    if (line === '' || line.startsWith('#')) continue;
    const key = (rest: string) => /^[A-Za-z_][A-Za-z0-9_.]*/u.exec(rest)?.[0];
    let name = key(line);
    if (name === undefined) continue;
    line = rustTrimStart(line.slice(name.length));
    if (name === 'export' && !line.startsWith('=')) {
      name = key(line);
      if (name === undefined) continue;
      line = rustTrimStart(line.slice(name.length));
    }
    if (!line.startsWith('=')) continue;
    line = rustTrimStart(line.slice(1));
    const used: Substitution[] = [];
    const source = line === '' || line.startsWith('#') ? codexDotenvText('dotenvAssignment', '', line, []) : parseValue(line, (reference, start) => {
      const inherited = Object.hasOwn(env, reference) ? env[reference] : undefined;
      const fromFile = Object.hasOwn(entries, reference) || inherited === undefined;
      const assignment = fromFile ? assignments.get(reference) : {
        source: codexCredentialEnvironment('dotenvConstituent', inherited, undefined), substitutions: [],
      };
      if (assignment === undefined) return '';
      const resolved = assignment.source.text;
      if (resolved !== '') used.push({ start, end: start + resolved.length, assignment });
      return resolved;
    });
    if (source === undefined) continue;
    const assignment = { source, substitutions: used };
    assignments.set(name, assignment);
    if (!name.toUpperCase().startsWith(CODEX_PREFIX)) {
      Object.defineProperty(entries, name, { value: source.text, enumerable: true, configurable: true });
      accepted.set(name, assignment);
    }
  }
  return entries;
}
