// ------------------------------------------------------------------------------------------------
//                claudeStoreCensus.ts - The sections and fields Claude Code's own writers give its credential store, from its code as text, never run (review 23)
// ------------------------------------------------------------------------------------------------

const ID = '[A-Za-z_$][\\w$]*';
const escape = (text: string) => text.replace(/[$.*+?()[\]{}|\\^]/gu, '\\$&');

/** Index just past the string literal opening at `start`. */
function skipString(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length && text[index] !== text[start]) index += text[index] === '\\' ? 2 : 1;
  return index + 1;
}

/** Index just past the bracket closing the one at `start`, skipping strings and template literals with their substitutions. */
export function closeOf(text: string, start: number): number {
  const stack: string[] = [];
  for (let index = start; index < text.length;) {
    const char = text[index]!;
    if (stack.at(-1) === '`') {
      if (char === '\\') index += 2;
      else if (char === '`') stack.pop(), index += 1;
      else if (text.startsWith('${', index)) stack.push('${'), index += 2;
      else index += 1;
      continue;
    }
    if (char === '"' || char === "'") { index = skipString(text, index); continue; }
    if (char === '`' || '([{'.includes(char)) stack.push(char);
    else if (')]}'.includes(char)) {
      stack.pop();
      if (stack.length === 0) return index + 1;
    }
    index += 1;
  }
  return text.length;
}

/** End of the expression starting at `start`: the next comma or closing bracket at its own depth. */
function valueEnd(text: string, start: number): number {
  for (let index = start, depth = 0; index < text.length;) {
    const char = text[index]!;
    if (char === '"' || char === "'") { index = skipString(text, index); continue; }
    if (char === '`') { index = closeOf(text, index); continue; }
    if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) { if (depth === 0) return index; depth -= 1; } else if (char === ',' && depth === 0) return index;
    index += 1;
  }
  return text.length;
}

/** What a configuration field's value takes from builders: the objects they return, for that value. */
type Returns = (value: string) => readonly string[];

/**
 * Each key the object literals inside a configuration field's value write, at any depth, as a path under that field,
 * with those the builders it uses return (`returns`). A call's arguments are what a builder is given
 * (`pLs({previous,issuedBy})`), not what it returns, so they are no paths.
 */
const pathsUnder = (field: string, value: string, returns?: Returns) => [value, ...(returns?.(value) ?? [])]
  .flatMap((text) => literalKeys(text, new Set(), true)).map((inner) => `${field}.${inner}`);

/** Index of the end of the statement starting at `start`: its `;`, or the bracket closing the block it is in. */
function statementEnd(text: string, start: number): number {
  for (let index = start, depth = 0; index < text.length;) {
    const char = text[index]!;
    if (char === '"' || char === "'") { index = skipString(text, index); continue; }
    if (char === '`') { index = closeOf(text, index); continue; }
    if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) { if (depth === 0) return index; depth -= 1; } else if (char === ';' && depth === 0) return index;
    index += 1;
  }
  return text.length;
}

/**
 * What the function `name` returns, as text: each `return` statement's expression in its definition nearest `at`, since
 * a minified build reuses short names across modules.
 */
function returnedBy(code: string, name: string, at: number): string[] {
  let nearest = -1;
  for (const found of code.matchAll(new RegExp(`(?<![\\w$.])function ${escape(name)}\\(`, 'gu'))) {
    if (nearest < 0 || Math.abs(found.index - at) < Math.abs(nearest - at)) nearest = found.index;
  }
  if (nearest < 0) return [];
  const open = code.indexOf('{', closeOf(code, code.indexOf('(', nearest)));
  const body = code.slice(open + 1, closeOf(code, open) - 1);
  return [...body.matchAll(/(?<![\w$.])return(?![\w$])/gu)].map((found) => body.slice(found.index + 6, statementEnd(body, found.index + 6)));
}

/**
 * What an expression's object comes from beyond its own literal keys: the expression itself when it is a call or a
 * variable, else each spread at its top level (`{...sDr(e),x:1}`), as text.
 */
function* objectSources(expression: string): Iterable<string> {
  if (new RegExp(`^${ID}(?:\\(|$)`, 'u').test(expression)) {
    yield expression;
    return;
  }
  if (!expression.startsWith('{')) return;
  for (let index = 1; index < expression.length;) {
    const char = expression[index]!;
    if (char === '"' || char === "'") { index = skipString(expression, index); continue; }
    if ('([{'.includes(char)) { index = closeOf(expression, index); continue; }
    if (expression.startsWith('...', index) && '{,'.includes(expression[index - 1]!)) {
      const end = valueEnd(expression, index + 3);
      const spread = expression.slice(index + 3, end);
      if (new RegExp(`^${ID}(?:\\(|$)`, 'u').test(spread)) yield spread;
      index = end;
      continue;
    }
    index += 1;
  }
}

/** The keys an expression's object literals write, at any depth; inside a configuration field (`nested`), each as a path under it. */
function literalKeys(text: string, nested: ReadonlySet<string>, skipCalls = false, returns?: Returns): string[] {
  const keys: string[] = [];
  const key = new RegExp(`(${ID}):`, 'y');
  for (let index = 0; index < text.length;) {
    const char = text[index]!;
    if (char === '"' || char === "'") { index = skipString(text, index); continue; }
    if (skipCalls && char === '(' && /[\w$]/u.test(text[index - 1] ?? '')) { index = closeOf(text, index); continue; }
    key.lastIndex = index + 1;
    const found = char === '{' || char === ',' ? key.exec(text) : null;
    if (found) {
      keys.push(found[1]!);
      index = key.lastIndex;
      if (nested.has(found[1]!)) {
        index = valueEnd(text, key.lastIndex);
        keys.push(...pathsUnder(found[1]!, text.slice(key.lastIndex, index), returns));
      }
      continue;
    }
    index += 1;
  }
  return keys;
}

/** The depth-1 keys of the object literal opening at `start`, each with its value, those a conditional spread adds included. */
function memberValues(text: string, start: number): [string, string][] {
  const end = closeOf(text, start) - 1;
  const members: [string, string][] = [];
  const key = new RegExp(`(${ID}):`, 'y');
  for (let index = start + 1; index < end;) {
    key.lastIndex = index;
    const found = '{,'.includes(text[index - 1]!) ? key.exec(text) : null;
    if (found) {
      const close = valueEnd(text, key.lastIndex);
      members.push([found[1]!, text.slice(key.lastIndex, close)]);
      index = close;
      continue;
    }
    if (text.startsWith('...', index)) {
      const spread = text.slice(index + 3, valueEnd(text, index + 3));
      for (const nested of spread.matchAll(/(?:&&|\?|:)\{/gu)) members.push(...memberValues(spread, nested.index + nested[0].length - 1));
      index += 3 + spread.length;
      continue;
    }
    const char = text[index]!;
    if (char === '"' || char === "'") index = skipString(text, index);
    else if (char === '`' || '([{'.includes(char)) index = closeOf(text, index);
    else index += 1;
  }
  return members;
}

export interface ClaudeStoreCensus {
  /** The function returning the store, named as the build minified it. */
  readonly accessor: string;
  readonly writers: number;
  /** Each section the writers give the store, with every field found for it: written, built for it, or read from it. */
  readonly sections: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * The census of Claude Code's credential store from its code as text: the store's accessor (the function whose
 * `mutate` writers set `claudeAiOauth`); every writer (each `mutate` on it, directly or through a local alias); each
 * section, a top-level key of the state a writer returns (spread from the state it was given), one it destructures,
 * deletes or assigns; and each section's fields: the keys its writers' values write, those of an object built for that
 * value in the writer's function, and those read from the section or an entry of it, directly or through a local alias.
 * The keys a field `nested` names (one classified configuration) holds are no fields of the section: each is a path
 * under that field (`discoveryState.authorizationServerUrl`), which the list must classify too.
 */
export function claudeStoreCensus(code: string, nested: ReadonlySet<string> = new Set()): ClaudeStoreCensus {
  const direct = new RegExp(`(?<![\\w$.])(${ID})\\(\\)\\.mutate\\(`, 'gu');
  let accessor: string | undefined;
  for (const found of code.matchAll(direct)) {
    const open = found.index + found[0].length - 1;
    if (code.slice(open, closeOf(code, open)).includes('claudeAiOauth')) { accessor = found[1]; break; }
  }
  if (accessor === undefined) return { accessor: '', writers: 0, sections: new Map() };
  const starts = new Set<number>();
  for (const found of code.matchAll(new RegExp(`(?<![\\w$.])${escape(accessor)}\\(\\)\\.mutate\\(`, 'gu'))) starts.add(found.index + found[0].length - 1);
  for (const found of code.matchAll(new RegExp(`(?<![\\w$.])(${ID})=${escape(accessor)}\\(\\)`, 'gu'))) {
    const alias = new RegExp(`(?<![\\w$.])${escape(found[1]!)}\\.mutate\\(`, 'gu');
    alias.lastIndex = found.index + found[0].length;
    const use = alias.exec(code);
    if (use && use.index < alias.lastIndex + 4000) starts.add(use.index + use[0].length - 1);
  }
  const sections = new Map<string, Set<string>>();
  const fieldsOf = (section: string) => sections.get(section) ?? sections.set(section, new Set()).get(section)!;
  for (const open of [...starts].sort((a, b) => a - b)) {
    const body = code.slice(open, closeOf(code, open));
    const state = new RegExp(`^\\(\\(?(${ID})\\)?=>`, 'u').exec(body)?.[1];
    if (!state) continue;
    const name = escape(state);
    const enclosing = code.slice(Math.max(0, code.lastIndexOf('function', open)), open);
    // The builders whose result becomes a configuration field's object: the value's call (through a wrapper,
    // `Re(Nna(...))`), a spread at its top level (`...sDr(...)`), or a variable the writer assigned one to (`let h=Hna(...)`).
    const returns: Returns = (value) => [...objectSources(value.trim())].flatMap((source) => {
      const call = new RegExp(`^(${ID})\\((.*)$`, 'su').exec(source);
      if (call) return [call[1]!, ...[...objectSources(call[2]!.trim())].filter((inner) => inner.includes('('))
        .map((inner) => new RegExp(`^(${ID})\\(`, 'u').exec(inner)?.[1]).filter((name): name is string => !!name)];
      const bound = new RegExp(`(?:\\b(?:let|const|var) |,)${escape(source)}=(${ID})\\(`, 'u').exec(body);
      return bound ? [bound[1]!] : [];
    }).flatMap((builder) => returnedBy(code, builder, open));
    for (const spread of body.matchAll(new RegExp(`\\{\\.\\.\\.(?:${ID}\\()?${name}[,)}]`, 'gu'))) {
      for (const [section, value] of memberValues(body, spread.index)) {
        const fields = fieldsOf(section);
        for (const key of literalKeys(value, nested, false, returns)) fields.add(key);
        // A bare variable the value stores, never a computed key (`[server]`), which names an entry.
        for (const [, variable] of value.matchAll(new RegExp(`(?<![\\w$.[])(${ID})(?![\\w$(:.?\\]])`, 'gu'))) {
          const built = [...enclosing.matchAll(new RegExp(`(?:\\b(?:let|const|var) |,)${escape(variable!)}=\\{`, 'gu'))].at(-1);
          if (!built) continue;
          for (const [key, member] of memberValues(enclosing, built.index + built[0].length - 1)) {
            fields.add(key);
            if (nested.has(key)) for (const path of pathsUnder(key, member, returns)) fields.add(path);
          }
        }
      }
    }
    for (const found of body.matchAll(new RegExp(`(?:let|const|var)\\{([^{}]*)\\}=${name}(?![\\w$])`, 'gu'))) {
      for (const [, key] of found[1]!.matchAll(new RegExp(`(?:^|,)(${ID}):`, 'gu'))) fieldsOf(key!);
    }
    for (const found of body.matchAll(new RegExp(`(?:delete ${ID}\\.(${ID}))|(?:${ID}\\.(${ID})=(?!=))`, 'gu'))) fieldsOf((found[1] ?? found[2])!);
  }
  const names = [...sections.keys()].map(escape).join('|');
  const entry = '(?:\\??\\.?\\[[^\\]]{1,80}\\])?';
  // A member called is a method, never a stored field.
  const member = `\\??\\.(${ID})(?![\\w$(])`;
  for (const found of code.matchAll(new RegExp(`[.?](${names})${entry}${member}`, 'gu'))) sections.get(found[1]!)!.add(found[2]!);
  for (const found of code.matchAll(new RegExp(`(?<![\\w$.])(${ID})=[^;,=]{0,60}?[.?](${names})${entry}(?=[;,)])`, 'gu'))) {
    // The alias holds the section until it is bound again or another function begins.
    const alias = escape(found[1]!);
    const rest = code.slice(found.index + found[0].length, found.index + found[0].length + 800);
    const bound = rest.search(new RegExp(`(?<![\\w$.])${alias}=(?!=)|[(,]${alias}[),]|(?<![\\w$.])${alias}=>|function`, 'u'));
    const after = bound < 0 ? rest : rest.slice(0, bound);
    for (const [, field] of after.matchAll(new RegExp(`(?<![\\w$.])${alias}${member}`, 'gu'))) sections.get(found[2]!)!.add(field!);
  }
  return { accessor, writers: starts.size, sections };
}
