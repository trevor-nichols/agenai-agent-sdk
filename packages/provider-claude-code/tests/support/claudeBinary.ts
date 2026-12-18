// ------------------------------------------------------------------------------------------------
//                claudeBinary.ts - Reading the installed Claude Code's own expansion code (census, drift check)
// ------------------------------------------------------------------------------------------------
// The recorded .328 and .332 executables embed JavaScript modules as text after NUL and `// @bun`.
// Releases without those modules fail the source census. These helpers find the module that defines a given
// anchor, cut an array literal out of it by bracket matching, and evaluate it with the arrays it
// spreads resolved by name, so a test compares the provider's mirror with the binary it runs; and
// they find a module's imports and exports, which claudeUses.ts follows to every use of a function.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** The installed Claude Code executable the SDK runs, or undefined when this platform's package is absent. */
export function installedClaudeCode(): string | undefined {
  try {
    // As the SDK finds it: its platform package, resolved from the SDK's own entry point.
    const sdk = require.resolve('@anthropic-ai/claude-agent-sdk');
    return createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude${process.platform === 'win32' ? '.exe' : ''}`);
  } catch {
    return undefined;
  }
}

export interface ClaudeCodeSource {
  readonly version: string | undefined;
  /** The embedded module that contains `anchor`. */
  readonly module: (anchor: string) => string;
  /** Every distinct embedded module that contains `anchor` (the executable carries some modules in more than one build). */
  readonly modules: (anchor: string) => readonly string[];
  /** Every distinct module that imports `name` (an export of another module). */
  readonly importers: (name: string) => readonly string[];
  /** Every distinct module that imports `exported`, with the name it binds it to (`import{exported as local}`). */
  readonly imports: (exported: string) => readonly Readonly<{ module: string; local: string }>[];
  /** Every distinct module that exports `exported`. */
  readonly exporters: (exported: string) => readonly string[];
}

/** Each `{ name, as }` entry of a module's `import{...}from` or `export{...}` lists. */
function bindings(module: string, list: RegExp): readonly Readonly<{ name: string; as: string }>[] {
  return [...module.matchAll(list)].flatMap((match) => match[1]!.split(',').map((entry) => {
    const [name, as] = entry.trim().split(/\s+as\s+/u) as [string, string | undefined];
    return { name, as: as ?? name };
  }));
}

/** The names under which `module` exports its own `local`. */
export function exportedAs(module: string, local: string): readonly string[] {
  return bindings(module, /export\{([^}]*)\}/gu).filter((entry) => entry.name === local).map((entry) => entry.as);
}

/** The embedded JavaScript of `executable`, split into its modules. */
export function readClaudeCodeSource(executable: string): ClaudeCodeSource {
  const text = readFileSync(executable).toString('latin1');
  // Claude Code's modules carry Anthropic's header; Bun's own runtime and the bytecode's string tables do not.
  const modules = text.split('\u0000// @bun').filter((module) => module.slice(0, 400).includes('(c) Anthropic PBC'));
  // A read that finds no Claude Code module fails rather than passing empty.
  if (modules.length === 0) throw new Error(`no Claude Code module in ${executable}`);
  const decoded = (module: string) => Buffer.from(module, 'latin1').toString('utf8');
  const containing = (test: (module: string) => boolean) => [...new Set(modules.filter(test))].map(decoded);
  return {
    version: /\/\/ Version: (\d+\.\d+\.\d+)/u.exec(text)?.[1],
    modules: (anchor) => containing((module) => module.includes(anchor)),
    importers: (name) => containing((module) => new RegExp(`import\\{[^}]*(?<![\\w$])${name.replace(/\$/gu, '\\$')}(?![\\w$])[^}]*\\}from`, 'u').test(module)),
    imports: (exported) => containing((module) => module.includes(exported)).flatMap((module) =>
      bindings(module, /import\{([^}]*)\}from/gu).filter((entry) => entry.name === exported).map((entry) => ({ module, local: entry.as }))),
    exporters: (exported) => containing((module) => module.includes(exported)).filter((module) =>
      bindings(module, /export\{([^}]*)\}/gu).some((entry) => entry.as === exported)),
    module(anchor) {
      // The executable embeds some modules more than once; identical copies are one module.
      const found = [...new Set(modules.filter((module) => module.includes(anchor)))];
      if (found.length !== 1) throw new Error(`${found.length} distinct modules contain ${JSON.stringify(anchor)}`);
      return Buffer.from(found[0]!, 'latin1').toString('utf8');
    },
  };
}

/** Where a `/` at `at` starts a regular expression literal rather than a division (by the token before it). */
function regexStarts(source: string, at: number): boolean {
  let before = at - 1;
  while (before >= 0 && /\s/u.test(source[before]!)) before -= 1;
  if (before < 0 || '(,=:[!&|?{};+-*%<>~^'.includes(source[before]!)) return true;
  return /(?:^|[^\w$])(?:return|typeof|case|void|in|of|delete|throw|yield|await)$/u.test(source.slice(Math.max(0, before - 8), before + 1));
}

/** The index just past the string, template, comment or regular expression literal starting at `at`, or `at` itself. */
function skipLiteral(source: string, at: number): number {
  const char = source[at]!;
  if (char === '"' || char === '\'' || char === '`') {
    let index = at + 1;
    for (; index < source.length && source[index] !== char; index += 1) {
      if (source[index] === '\\') index += 1;
      else if (char === '`' && source[index] === '$' && source[index + 1] === '{') index += bracketed(source, index + 1).length;
    }
    return index + 1;
  }
  if (char !== '/') return at;
  if (source[at + 1] === '/') return source.indexOf('\n', at) < 0 ? source.length : source.indexOf('\n', at);
  if (source[at + 1] === '*') return source.indexOf('*/', at + 2) + 2;
  if (!regexStarts(source, at)) return at;
  let index = at + 1;
  for (let inClass = false; index < source.length; index += 1) {
    const current = source[index]!;
    if (current === '\\') index += 1;
    else if (current === '[') inClass = true;
    else if (current === ']') inClass = false;
    else if (current === '/' && !inClass) break;
  }
  return index + 1;
}

/** The text of the bracketed literal that starts at `at` (strings, templates, comments and regular expressions skipped). */
export function bracketed(source: string, at: number): string {
  const open = source[at]!;
  const close = open === '[' ? ']' : open === '{' ? '}' : ')';
  let depth = 0;
  for (let index = at; index < source.length; index += 1) {
    const past = skipLiteral(source, index);
    if (past !== index) {
      index = past - 1;
      continue;
    }
    const char = source[index]!;
    if (char === open) depth += 1;
    else if (char === close && (depth -= 1) === 0) return source.slice(at, index + 1);
  }
  throw new Error(`An unterminated literal at ${at}`);
}

/** The array literal a module assigns to `name` (`name=[...]`), with every name it references resolved in the same module. */
export function arrayIn(module: string, name: string): readonly string[] {
  return evaluate(module, literalOf(module, name, '['));
}

/** The elements of the array literal enclosing `anchor`, from `anchor` to its end, with every name they reference resolved. */
export function arrayTail(module: string, anchor: string): readonly string[] {
  const at = module.indexOf(anchor);
  if (at < 0) throw new Error(`No anchor ${anchor}`);
  for (let open = module.lastIndexOf('[', at); open >= 0; open = module.lastIndexOf('[', open - 1)) {
    const literal = bracketed(module, open);
    if (open + literal.length > at) return evaluate(module, `[${module.slice(at, open + literal.length - 1)}]`);
  }
  throw new Error(`No array around ${anchor}`);
}

function literalOf(module: string, name: string, open: '[' | '"'): string {
  const match = new RegExp(`(?:^|[,;\\s{(])${name.replace(/\$/gu, '\\$')}=${open === '[' ? '\\[' : '"'}`, 'u').exec(module);
  if (!match) throw new Error(`No ${open === '[' ? 'array' : 'string'} ${name}`);
  const at = match.index + match[0].length - 1;
  return open === '[' ? bracketed(module, at) : module.slice(at, module.indexOf('"', at + 1) + 1);
}

/** A literal of strings and named arrays or strings (spread or not), each name resolved in `module`. */
function evaluate(module: string, literal: string): readonly string[] {
  const names = [...new Set([...literal.replace(/"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/gu, '""').matchAll(/[A-Za-z_$][\w$]*/gu)]
    .map((match) => match[0]))];
  const values = names.map((name) => {
    try { return arrayIn(module, name); } catch { return JSON.parse(literalOf(module, name, '"')) as string; }
  });
  return new Function(...names, `return ${literal};`)(...values) as string[];
}

/** Every call of `name(` in `module`, by the innermost named function whose text spans it. */
export function callersOf(module: string, name: string): readonly string[] {
  const found: string[] = [];
  const pattern = new RegExp(`(?<![\\w$.])${name.replace(/\$/gu, '\\$')}\\(`, 'gu');
  for (const match of module.matchAll(pattern)) {
    if (module.slice(Math.max(0, match.index - 9), match.index) === 'function ') continue;
    found.push(spanning(module, match.index));
  }
  return found;
}

/** The innermost named function whose text spans `at`, with where it starts; undefined at a module's top level. */
export function spanningAt(module: string, at: number): Readonly<{ name: string; start: number }> | undefined {
  for (let start = module.lastIndexOf('function ', at); start >= 0; start = module.lastIndexOf('function ', start - 1)) {
    const name = /^function ([\w$]+)\(/u.exec(module.slice(start))?.[1];
    if (name && start + functionText(module, name, start).length > at) return { name, start };
  }
  return undefined;
}

const spanning = (module: string, at: number) => spanningAt(module, at)?.name ?? '(module)';

/** The full text (`function name(...){...}`) of the function a module defines as `name`. */
export function functionText(module: string, name: string, from = 0): string {
  const at = module.indexOf(`function ${name}(`, from);
  if (at < 0) throw new Error(`No function ${name}`);
  const params = bracketed(module, module.indexOf('(', at));
  const body = module.indexOf('{', module.indexOf('(', at) + params.length);
  return module.slice(at, body + bracketed(module, body).length);
}

/** The name of the function whose text holds `anchor`. */
export function enclosingFunction(module: string, anchor: string): string {
  const at = module.indexOf(anchor);
  if (at < 0) throw new Error(`No anchor ${anchor}`);
  const name = spanning(module, at);
  if (name === '(module)') throw new Error(`No function holds ${anchor}`);
  return name;
}

/**
 * A function's code with its minified names normalized away, so only a change to what it does changes the result: strings,
 * keywords, property names after one `.` and object keys (after `{` or `,`, before `:`) stay; every other name becomes `_`, inside
 * a template literal's substitutions too.
 */
export function fingerprint(text: string): string {
  return createHash('sha256').update(normalize(text)).digest('hex').slice(0, 16);
}

/** A function's code with the platform it was built for, which Bun writes in as a literal (`"darwin"in x`, `x.darwin`), named `PLATFORM`. */
export function platformNeutral(text: string, platform: string = process.platform): string {
  return text.replaceAll(`"${platform}"`, '"PLATFORM"').replace(new RegExp(`\\.${platform}(?![\\w$])`, 'gu'), '.PLATFORM');
}

function normalize(text: string): string {
  let out = '';
  for (let index = 0; index < text.length;) {
    const past = skipLiteral(text, index);
    if (past !== index) {
      const literal = text.slice(index, past).replace(/\/\$bunfs\/root\/chunk-[a-z0-9]+\.js/gu, 'chunk');
      out += literal.startsWith('`') ? template(literal) : literal;
      index = past;
      continue;
    }
    const name = /^[A-Za-z_$][\w$]*/u.exec(text.slice(index))?.[0];
    if (name === undefined || /[\w$]/u.test(text[index - 1] ?? '')) {
      out += text[index];
      index += 1;
      continue;
    }
    // A property follows one `.` (or `?.`); a name after a spread's `...` is a name; an object key precedes `:` after `{` or `,`.
    const property = text[index - 1] === '.' && text[index - 2] !== '.';
    const key = /^\s*:/u.test(text.slice(index + name.length)) && /[{,]\s*$/u.test(text.slice(Math.max(0, index - 8), index));
    out += property || key || KEYWORDS.has(name) ? name : '_';
    index += name.length;
  }
  return out;
}

/** A template literal with each substitution's code normalized. */
function template(literal: string): string {
  let out = '';
  for (let index = 0; index < literal.length; index += 1) {
    if (literal[index] === '\\') { out += literal.slice(index, index + 2); index += 1; continue; }
    if (literal[index] === '$' && literal[index + 1] === '{') {
      const substitution = bracketed(literal, index + 1);
      out += `\${${normalize(substitution.slice(1, -1))}}`;
      index += substitution.length;
      continue;
    }
    out += literal[index];
  }
  return out;
}

const KEYWORDS = new Set(['function', 'return', 'let', 'const', 'var', 'if', 'else', 'for', 'of', 'in', 'while', 'new', 'typeof', 'void',
  'throw', 'try', 'catch', 'finally', 'async', 'await', 'yield', 'switch', 'case', 'default', 'break', 'continue', 'null', 'undefined',
  'true', 'false', 'this', 'instanceof', 'delete', 'do', 'class', 'extends', 'super', 'import', 'export', 'from']);
