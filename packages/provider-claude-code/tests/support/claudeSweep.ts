// ------------------------------------------------------------------------------------------------
//                claudeSweep.ts - Every environment variable and path the installed Claude Code reads (census sweep)
// ------------------------------------------------------------------------------------------------
// The ambient store census comes from a mechanical sweep of the binary (checklist 6), so a store is never
// found one review at a time: every environment variable Claude's embedded modules read, whatever the
// receiver (`process.env`, `globalThis.process?.env`, `Bun.env` or any `env` object: a member, `NAME` or
// `["NAME"]`, optionally chained; a destructuring of it; an upper-case member of a name it is assigned
// to; a computed key, a template or joined parts on any binding), every name Claude's typed environment
// defines, and every path literal they hold (a dot-file or dot-directory, a `~/` path, or an absolute
// one). tests/support/releases/2.1.328/ambient-sweep.json classifies each with its evidence; a name a
// substitution leaves open holds `*` and is classified only by hand.

import { readClaudeCodeSource } from './claudeBinary.js';

const MEMBER = /\benv(?:\?\.|\.)([A-Za-z_][A-Za-z0-9_]*)|\benv(?:\?\.)?\[\s*["'`]([^"'`$]+)["'`]\s*\]/gu;
/** A destructuring of an environment object: `{A, B: b, C = d} = process.env`. */
const DESTRUCTURED = /\{([^{}()]*)\}\s*=\s*(?:[\w$]+(?:\?\.|\.))*env\b(?![\w$.?[])/gu;
/** A name an environment object is assigned to: `e = process.env`, `e = globalThis.process?.env`, `e = Bun.env`. */
const ALIAS = /(?:\b(?:let|const|var)\s+|[,(]\s*)([\w$]+)\s*=\s*(?:[\w$]+(?:\?\.|\.))*env\b(?![\w$.?[])/gu;
const NAME = String.raw`[A-Za-z_][A-Za-z0-9_]*`;
const QUOTED = String.raw`["'\x60](${NAME})["'\x60]`;
/** A computed read: `env[key]`, the key no literal, or its lower- or upper-case form (`env[e.toLowerCase()]`). */
const COMPUTED = /\benv(?:\?\.)?\[\s*([\w$]+(?:\.[\w$]+)?)(\.to(?:Lower|Upper)Case\(\))?\s*\]/gu;
const CASED = String.raw`(?:\.to(?:Lower|Upper)Case\(\))?`;
/**
 * Upper-case text with substitutions (`OTEL_EXPORTER_OTLP_${signal}_HEADERS`) as a key read on any binding or as a call's argument;
 * never a key written, deleted or given to an object literal.
 */
const TEMPLATE = /(?<!\bdelete\s+[\w$.?]+\[\s*)(?<=(?:[\w$\])]|\?\.)\[\s*|[\w$]\(\s*|[\w$]\([^()`;]*,\s*)`((?:[A-Z0-9_]*\$\{[^`{}]*\})+[A-Z0-9_]*)`(?=\s*[\]),])(?!\s*\]\s*(?:=(?!=)|:))/gu;
/** An array of name parts joined into one (`["SELF_HOSTED","RUNNER_POOL_SECRET"].join("_")`). */
const JOINED = /\[((?:\s*["'`][A-Za-z0-9_]+["'`]\s*,)*\s*["'`][A-Za-z0-9_]+["'`]\s*)\]\.join\(\s*["'`]([^"'`]*)["'`]\s*\)/gu;
const escape = (text: string) => text.replace(/[$.]/gu, (character) => `\\${character}`);

/**
 * What one substitution of a template stands for: the string a constant is bound to (`${PREFIX}`), every string value of a constant
 * object (`${SIGNALS[e]}`), and otherwise `*`, which leaves the name a wildcard for the sweep fixture to classify by hand. A one-letter
 * name is a parameter, so it is never resolved.
 */
function substituted(code: string, expression: string): readonly string[] {
  const indexed = /^([\w$]{2,})\[[\w$]+\]$/u.exec(expression)?.[1];
  if (indexed) {
    const values = [...code.matchAll(new RegExp(`(?<![\\w$.])${escape(indexed)}\\s*=\\s*\\{([^{}]*)\\}`, 'gu'))]
      .flatMap((object) => [...object[1]!.matchAll(new RegExp(`:\\s*${QUOTED}`, 'gu'))].map((match) => match[1]!));
    return values.length > 0 ? values : ['*'];
  }
  if (!/^[\w$]{2,}$/u.test(expression)) return ['*'];
  const bound = [...code.matchAll(new RegExp(`(?<![\\w$.])${escape(expression)}\\s*=\\s*${QUOTED}`, 'gu'))].map((match) => match[1]!);
  return bound.length > 0 ? bound : ['*'];
}

/** Every name a template stands for, one per combination of its substitutions' values. */
function expanded(code: string, template: string): readonly string[] {
  return template.split(/(\$\{[^}]*\})/u).reduce<readonly string[]>((names, part) => {
    const values = part.startsWith('${') ? substituted(code, part.slice(2, -1).trim()) : [part];
    return names.flatMap((name) => values.map((value) => name + value));
  }, ['']).map((name) => name.replace(/\*+/gu, '*'));
}

/**
 * The names a computed read reaches, resolved within its module: a constant binding (`X="NAME"`), a constant object's member
 * (`env[w.KEY]`, `KEY:"NAME"`), a wrapper called with a literal (`S("NAME")`, where `S(e)` returns `env[e]`; both cases where it reads
 * `env[e.toLowerCase()]`, and a wildcard where the literal is joined to a variable: `S(protocol+"_proxy")`), an array a loop or
 * iteration callback walks into `env[item]` (inline, or a constant bound to it), a template read on any binding or passed to a call,
 * and joined name parts. A name a substitution leaves open holds `*`.
 */
export function claudeCodeComputedReads(code: string): ReadonlySet<string> {
  const names = new Set<string>();
  const add = (value: string | undefined) => { if (value && /^[A-Z][A-Z0-9_]*$/u.test(value)) names.add(value); };
  const addCased = (value: string, cased: boolean) => {
    if (!cased) return value.includes('*') ? names.add(value) : add(value);
    for (const form of [value.toLowerCase(), value.toUpperCase()]) names.add(form);
  };
  const strings = (list: string) => [...list.matchAll(new RegExp(QUOTED, 'gu'))].map((match) => match[1]!);
  const computed = [...code.matchAll(COMPUTED)];
  for (const key of new Set(computed.map((match) => match[1]!))) {
    const cased = computed.some((match) => match[1] === key && match[2] !== undefined);
    const [object, member] = key.split('.');
    if (member) {
      for (const literal of code.matchAll(new RegExp(`(?<![\\w$.])${escape(object!)}\\s*=\\s*(?:Object\\.freeze\\()?\\{([^{}]*)\\}`, 'gu'))) {
        add(new RegExp(`(?:^|,)\\s*${escape(member)}\\s*:\\s*${QUOTED}`, 'u').exec(literal[1]!)?.[1]);
      }
    } else {
      for (const match of code.matchAll(new RegExp(`(?<![\\w$.])${escape(object!)}\\s*=\\s*${QUOTED}`, 'gu'))) add(match[1]);
      // A wrapper: a function or arrow whose parameter is the key.
      const read = `env(?:\\?\\.)?\\[\\s*${escape(object!)}${CASED}\\s*\\]`;
      const wrappers = [...code.matchAll(new RegExp(`function\\s+([\\w$]+)\\(${escape(object!)}\\b[^)]*\\)\\{[^{}]{0,200}?${read}`, 'gu')),
        ...code.matchAll(new RegExp(`([\\w$]+)\\s*=\\s*\\(?${escape(object!)}\\)?\\s*=>[^;]{0,200}?${read}`, 'gu'))];
      for (const [, wrapper] of wrappers) {
        const called = `(?<![\\w$.])${escape(wrapper!)}\\(\\s*`;
        for (const match of code.matchAll(new RegExp(`${called}${QUOTED}(\\s*\\+)?`, 'gu'))) addCased(match[2] ? `${match[1]}*` : match[1]!, cased);
        for (const match of code.matchAll(new RegExp(`${called}[\\w$.]+\\s*\\+\\s*${QUOTED}`, 'gu'))) addCased(`*${match[1]}`, cased);
      }
      // An array walked into the key: `for (const key of [...])`, `[...].map((key) => ...)`, or a constant bound to the array.
      const walked = [...code.matchAll(new RegExp(`for\\s*\\(\\s*(?:let|const|var)\\s+${escape(object!)}\\s+of\\s+(\\[[^\\]]*\\]|[\\w$]+)`, 'gu')),
        ...code.matchAll(new RegExp(`(\\[[^\\]]*\\]|[\\w$]+)\\.(?:map|some|find|filter|forEach|every|flatMap|reduce)\\(\\s*\\(?\\s*${escape(object!)}\\s*\\)?\\s*=>`, 'gu'))];
      for (const [, list] of walked) {
        if (list!.startsWith('[')) strings(list!).forEach(add);
        else for (const bound of code.matchAll(new RegExp(`(?<![\\w$.])${escape(list!)}\\s*=\\s*(\\[[^\\]]*\\])`, 'gu'))) strings(bound[1]!).forEach(add);
      }
    }
  }
  for (const [, template] of code.matchAll(TEMPLATE)) {
    for (const name of expanded(code, template!)) if (/^[A-Z*][A-Z0-9_*]*$/u.test(name) && /[A-Z]{2}/u.test(name) && name.includes('_')) names.add(name);
  }
  for (const [, parts, separator] of code.matchAll(JOINED)) add(strings(parts!).join(separator));
  return names;
}

/** A typed environment's getter map: `NAME:()=>getter`. */
const GETTER = /[{,]([A-Za-z_][A-Za-z0-9_]*):\(\)=>[\w$]+(?=[,}])/gu;
const PATH = /["'`](~\/[\w.@/-]*|\.[\w-][\w.@/-]*|\/(?:etc|home|var|usr|Library|opt|tmp|proc|run|sys|dev|System|Applications|private)(?:\/[\w.@-]*)*\/?)["'`]/gu;
/** Words that only look like a variable member: an object's own methods and data fields. */
const NOT_VARIABLES = new Set(['get', 'set', 'has', 'delete', 'keys', 'values', 'entries', 'unset', 'reads', 'writes', 'error', 'hasError', 'signal', 'stack',
  'json', 'local', 'example', 'sample', 'test', 'base', 'extra', 'omit', 'organizations', 'production', 'development', 'php', 'nodeEnables', 'promptsUp',
  'withdrawsUnansweredAsk', 'Blob']);

export interface ClaudeCodeSweep {
  readonly modules: readonly string[];
  readonly variables: ReadonlySet<string>;
  readonly authentication: ReadonlySet<string>;
  readonly paths: ReadonlySet<string>;
}

/** Every member of Claude's authentication group needs explicit classification, even if its name looks ordinary. */
function authenticationNames(modules: readonly string[], typedModule: string): ReadonlySet<string> {
  const groups = modules.flatMap((code) => [...code.matchAll(/var ([\w$]+)=\{\};[\w$]+\(\1,(\{[^}]*\})\)/gu)]
    .filter((match) => /[{,]ANTHROPIC_API_KEY:/u.test(match[2]!))
    .map((match) => ({ code, body: match[2]! })));
  if (groups.length !== 1) throw new Error(`the sweep found ${groups.length} authentication groups`);
  const group = groups[0]!;
  if (group.code !== typedModule) throw new Error('authentication group outside the typed environment module');
  const names = new Set([...group.body.matchAll(GETTER)].map((match) => match[1]!));
  if (names.size !== group.body.split(',').length) throw new Error('invalid authentication getter or duplicate name');
  return names;
}

/** The sweep of `executable`: `typed` is an anchor of Claude's typed environment module. */
export function sweepClaudeCode(executable: string, typed: string): ClaudeCodeSweep {
  if (!typed.trim()) throw new Error('missing typed environment anchor');
  const modules = readClaudeCodeSource(executable).modules('');
  const typedModules = modules.filter((code) => code.includes(typed));
  // Ordinary reads alone still produce hundreds of names when the getter map goes missing.
  if (typedModules.length !== 1) throw new Error(`the sweep found ${typedModules.length} typed environment modules`);
  const typedModule = typedModules[0]!;
  const variables = new Set([...typedModule.matchAll(GETTER)].map((match) => match[1]!));
  if (!variables.size) throw new Error('the sweep found no typed environment getters');
  const authentication = authenticationNames(modules, typedModule);
  const paths = new Set<string>();
  for (const code of modules) {
    for (const match of code.matchAll(MEMBER)) {
      const name = match[1] ?? match[2]!;
      if (!NOT_VARIABLES.has(name)) variables.add(name);
    }
    for (const match of code.matchAll(DESTRUCTURED)) {
      for (const entry of match[1]!.split(',')) {
        const name = /^\s*(?:\.\.\.)?\s*([A-Za-z_][A-Za-z0-9_]*)/u.exec(entry)?.[1];
        if (name && !entry.trim().startsWith('...')) variables.add(name);
      }
    }
    for (const alias of new Set([...code.matchAll(ALIAS)].map((match) => match[1]!))) {
      const escaped = alias.replace(/\$/gu, '\\$');
      for (const match of code.matchAll(new RegExp(`(?<![\\w$.])${escaped}(?:\\?\\.|\\.)([A-Z][A-Z0-9_]*)\\b|(?<![\\w$.])${escaped}(?:\\?\\.)?\\[\\s*["'\`]([A-Z][A-Z0-9_]*)["'\`]\\s*\\]`, 'gu'))) {
        variables.add(match[1] ?? match[2]!);
      }
    }
    for (const name of claudeCodeComputedReads(code)) variables.add(name);
    for (const match of code.matchAll(PATH)) paths.add(match[1]!);
  }
  // A sweep that reads nothing fails rather than passing empty.
  if (modules.length === 0 || variables.size === 0 || paths.size === 0) {
    throw new Error(`the sweep of ${executable} read ${modules.length} modules, ${variables.size} variables and ${paths.size} paths`);
  }
  return { modules, variables, authentication, paths };
}
