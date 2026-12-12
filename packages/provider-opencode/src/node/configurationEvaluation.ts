// ------------------------------------------------------------------------------------------------
//                configurationEvaluation.ts - What a launched OpenCode substitutes in each file it loads, evaluated as it does (item 6) - Dependencies: configurationWalk, configurationDocuments, boundedFile
// ------------------------------------------------------------------------------------------------

import { isAbsolute, join, resolve } from 'node:path';

import type { OpenCodeFileRead } from './boundedFile.js';
import { openCodeJsoncValid, OPENCODE_REFERENCE, parseOpenCodeConfigurationText, type OpenCodeConfigurationJson as Json } from './configurationDocuments.js';
import { openCodeConfigurationStrings } from './configurationJsonStrings.js';
import { openCodeTraceTextEdits, openCodeWrittenConfiguration, type OpenCodeEvaluatedString, type OpenCodeTextEdit } from './configurationTextEdits.js';
import type { OpenCodeReferencePosition, OpenCodeSubstitution } from './configurationWalk.js';

/** What a server the provider launched resolves its configuration against: the exact environment passed, and its directory. */
export interface OpenCodeLaunchResolution {
  readonly env: Readonly<Record<string, string>>;
  /** The server's working directory, which the inline configuration's relative `{file:…}` resolves against. */
  readonly cwd: string;
}

export type OpenCodeEvaluatedReference = Readonly<{ position: OpenCodeReferencePosition; substitution: OpenCodeSubstitution; fileText?: string }>;
/** `resolved`: the document after OpenCode's last pass, when it still parses to an object. */
export type OpenCodeEvaluation = Readonly<{ references: readonly OpenCodeEvaluatedReference[]; untraced: number; unread: number;
  strings: readonly OpenCodeEvaluatedString[]; resolved?: Json; written?: Json; literals?: readonly string[] }>;

const ENV = /\{env:([^}]+)\}/gu;
const FILE = /\{file:([^}]+)\}/gu;
const escaped = (value: string) => JSON.stringify(value).slice(1, -1);

interface TextPass {
  readonly text: string;
  readonly envEdits: readonly OpenCodeTextEdit[];
  readonly fileEdits: readonly OpenCodeTextEdit[];
}

function acceptedConfiguration(source: string, { text, envEdits, fileEdits }: TextPass): OpenCodeEvaluation {
  const resolved = parseOpenCodeConfigurationText(text);
  const unread = fileEdits.filter((edit) => edit.unread).length;
  if (!resolved) return { references: [], strings: [], unread, untraced: 1 };
  const tokens = openCodeConfigurationStrings(text);
  const references: OpenCodeEvaluatedReference[] = [];
  let untraced = 0;
  const { strings, literals } = openCodeTraceTextEdits(source, tokens, envEdits, fileEdits, (position, edit) => {
    if (edit.untraced) untraced += 1;
    for (const value of edit.values) references.push({ position, substitution: { ...edit.binding, value }, fileText: edit.fileText });
  });
  return { references, strings, literals, untraced: untraced + tokens.skipped, unread, resolved,
    written: openCodeWrittenConfiguration(resolved, strings) };
}

/** Attach uses the identity edit map. Its environment is unknown, so its report supplies the effective values. */
export function openCodeConfigurationWithoutBindings(source: string): OpenCodeEvaluation {
  return acceptedConfiguration(source, { text: source, envEdits: [], fileEdits: [] });
}

/** An inline document with no references can be evaluated without waiting on file reads. */
export function openCodeLiteralConfiguration(source: string): OpenCodeEvaluation | undefined {
  return source.search(OPENCODE_REFERENCE) < 0 ? openCodeConfigurationWithoutBindings(source) : undefined;
}

/** `value` as JSON decodes it inside a string, or undefined when it decodes only with the text around it. */
function decoded(value: string): string | undefined {
  try {
    return JSON.parse(`"${value}"`) as string;
  } catch {
    return undefined;
  }
}

/**
 * Every reference OpenCode substitutes in one configuration file, evaluated as OpenCode 2.2.5's `ConfigVariable.substitute`
 * does over the file's text, map keys included. Each `{env:NAME}` takes the value the environment holds (empty when unset,
 * never trimmed), verbatim; then each `{file:path}` outside a `//` line takes the file's text, trimmed and JSON-escaped (a
 * missing file is empty), read relative to `base` (the file's directory, or for the inline configuration the server's),
 * `~/` from the `HOME` it received. When that text does not parse as JSONC, OpenCode substitutes again with each
 * environment value JSON-escaped, so the value is exactly what the environment holds; when it parses, the parser decodes
 * the escapes a value carries, and both forms are its. A value that decodes only with the text around it, a file that
 * could not be read in time, a `~/` without `HOME` (OpenCode would take its account's home), and anything nested
 * too deep to walk are untraced.
 */
export async function openCodeEvaluatedReferences(source: string, input: {
  readonly env: Readonly<Record<string, string>>;
  readonly base: string;
  readonly read: (path: string) => Promise<OpenCodeFileRead>;
}): Promise<OpenCodeEvaluation> {
  const value = (name: string) => input.env[name] || '';
  const reads = new Map<string, Promise<OpenCodeFileRead | undefined>>();
  const file = (name: string) => {
    let read = reads.get(name);
    if (!read) {
      const home = input.env.HOME;
      const path = name.startsWith('~/') ? (home ? join(home, name.slice(2)) : undefined) : isAbsolute(name) ? name : resolve(input.base, name);
      read = path === undefined ? Promise.resolve(undefined) : input.read(path);
      reads.set(name, read);
    }
    return read;
  };
  /** One of OpenCode's passes over the text, with the files it reads. */
  const pass = async (escape: boolean) => {
    const envEdits: OpenCodeTextEdit[] = [];
    const fileEdits: OpenCodeTextEdit[] = [];
    const text = source.replace(ENV, (match: string, name: string, start: number) => {
      const raw = value(name);
      const replacement = escape ? escaped(raw) : raw;
      const interpreted = escape ? raw : decoded(raw);
      envEdits.push({ start, end: start + match.length, length: replacement.length, binding: { kind: 'env', name },
        values: interpreted === undefined || interpreted === raw ? [raw] : [raw, interpreted], untraced: interpreted === undefined });
      return replacement;
    });
    const commented = (index: number) => text.slice(text.lastIndexOf('\n', index - 1) + 1, index).trimStart().startsWith('//');
    const matches = [...text.matchAll(FILE)];
    const contents = await Promise.all(matches.map((match) => (commented(match.index) ? undefined : file(match[1]!))));
    let result = '';
    let last = 0;
    matches.forEach((match, index) => {
      const read = contents[index];
      result += text.slice(last, match.index);
      last = match.index + match[0].length;
      if (commented(match.index)) result += match[0];
      else {
        const fileText = read?.kind === 'text' ? read.text : undefined;
        const trimmed = fileText?.trim() ?? '';
        const replacement = escaped(trimmed);
        const unread = read?.kind === 'unread';
        const untraced = read === undefined || unread;
        fileEdits.push({ start: match.index, end: last, length: replacement.length, binding: { kind: 'file', name: match[1]! },
          values: untraced ? [] : [trimmed], fileText, unread, untraced });
        result += replacement;
      }
    });
    return { text: result + text.slice(last), envEdits, fileEdits };
  };
  const verbatim = await pass(false);
  const escaping = source.includes('{env:') && !openCodeJsoncValid(verbatim.text);
  return acceptedConfiguration(source, escaping ? await pass(true) : verbatim);
}
