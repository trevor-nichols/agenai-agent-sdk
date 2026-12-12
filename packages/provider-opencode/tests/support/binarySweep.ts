// ------------------------------------------------------------------------------------------------
//                binarySweep.ts - Every environment variable, path and credential-file field OpenCode's binary reads, found mechanically (item 6)
// ------------------------------------------------------------------------------------------------

/** What a sweep finds, by kind: each item and how often its read shapes occur. */
export type OpenCodeSweep = Readonly<{ variables: Record<string, number>; paths: Record<string, number>; fields: Record<string, number> }>;
/** The first occurrence of each item, as binary text: the evidence a census entry starts from. */
export type OpenCodeSweepEvidence = Readonly<{ variables: Record<string, string>; paths: Record<string, string>; fields: Record<string, string> }>;

const IDENT = String.raw`[A-Za-z_$][\w$]*`;
const STRING = String.raw`"([^"\\\n]{1,120})"|'([^'\\\n]{1,120})'`;
/** A name shaped like an environment variable: snake case, upper or lower, or upper case. */
const ENV_SHAPED = /^(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[A-Z][A-Z0-9]+|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)$/u;
/** An upper snake case literal carrying a credential term, singular or plural: a credential variable's name, whatever code reads it. */
const CREDENTIAL_NAMED = /["'`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:[A-Z0-9]+_)*(?:TOKENS?|KEYS?|SECRETS?|PASSWORDS?|PASSWD|PASS|PAT|CREDENTIALS?|CREDS|AUTH|COOKIES?)(?:_[A-Z0-9]+)*)["'`]/gu;
/** A name list's element: an environment-shaped string, or another list spread in. */
const LISTED_NAME = String.raw`"[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+"|\.\.\.${IDENT}`;
/** A path segment: no space, quote or scheme separator. */
const SEGMENT = /^[\w@.%+~-]+$/u;
/** A field naming a file, or carrying a credential term, in the snake case credential files use. */
const FIELD = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u;
const FIELD_KIND = /(?:_path|_file|_location|_dir|_directory)$|token|secret|key|password|passwd|credential|auth|cert|private|saml|session|login|bearer|sso/u;
const PATH_CALLS = String.raw`(?<![\w$])(?:[\w$]+\.)*?(join|resolve|readFileSync|readFile|existsSync|exists|statSync|stat|lstatSync|lstat|readdirSync|readdir|openSync|accessSync|access|realpathSync|realpath|readFileStringSafe|readDirectory|readJson|file)\(`;
/** A literal a path is built from, whatever function builds it: a dot-name, or a file with a configuration or key extension. */
const PATH_LITERAL = /"(\.[A-Za-z0-9][\w.-]{0,40}|[\w.-]{1,60}\.(?:json|jsonc|toml|ya?ml|ini|db|sqlite|pem|key|crt|cert|p12|pfx|cfg|conf|env))"/gu;
/** A template a dot-name is built from (`.claude${w}.json`), each interpolation `*`. */
const PATH_TEMPLATE = /`(\.[A-Za-z0-9][\w.-]{0,40}(?:\$\{[^}`]{1,40}\}[\w.-]{0,40})+)`/gu;

/** The process environment, however it is reached: `process.env`, `globalThis.process?.env`, `Bun.env`, `import.meta.env`. */
const DIRECT_ENV = String.raw`(?:(?:globalThis|global|self|window)\??\.)?(?:process\??\.env|Bun\??\.env|import\.meta\??\.env)`;
/** Any other receiver's `env` (`e.env`, `t.options?.env`): its environment-shaped members are swept too. */
const ANY_ENV = String.raw`(?!(?:(?:globalThis|global|self|window)\??\.)?(?:process|Bun|import\.meta)\??\.env\b)${IDENT}(?:\??\.${IDENT})*\??\.env\b`;
/** How far past its binding a scoped alias is read: a minified function's reach. */
const ALIAS_SCOPE = 2_000;

const literalOf = (match: RegExpMatchArray, from: number) => match.slice(from, from + 2).find((group) => group !== undefined)!;

/** The modules a Bun-compiled binary embeds, each from its `// @bun` header to the next; past the last, at most 4 MB. */
export function openCodeBinaryModules(text: string): readonly string[] {
  const starts = [...text.matchAll(/\/\/ @bun/gu)].map((match) => match.index);
  return starts.map((start, index) => text.slice(start, starts[index + 1] ?? Math.min(text.length, start + 4_194_304)));
}

/** The release a binary was built as: its version declared beside its channel and `cli` (`var Hn="2.2.5",Kl="latest",X0="cli"`). */
export function openCodeBinaryVersion(text: string): string | undefined {
  return /="(\d+\.\d+\.\d+[^"]*)",[\w$]+="[a-z]+",[\w$]+="cli"/u.exec(text)?.[1];
}

/** The build a binary is, by its executable header (ELF or 64-bit Mach-O and its machine): `linux-x64`, `darwin-arm64`. */
export function openCodeBinaryBuild(bytes: Buffer): string | undefined {
  if (bytes.length >= 20 && bytes.readUInt32BE(0) === 0x7f454c46) return ({ 0x3e: 'linux-x64', 0xb7: 'linux-arm64' } as Record<number, string>)[bytes.readUInt16LE(18)];
  if (bytes.length >= 8 && bytes.readUInt32LE(0) === 0xfeedfacf) {
    return ({ 0x01000007: 'darwin-x64', 0x0100000c: 'darwin-arm64' } as Record<number, string>)[bytes.readUInt32LE(4)];
  }
  return undefined;
}

/** A call's arguments, split at their top-level commas, when its parentheses close within 400 characters. */
function callArguments(text: string, open: number): readonly string[] | undefined {
  let depth = 0;
  let start = open + 1;
  const parts: string[] = [];
  let quote: string | undefined;
  for (let at = open; at < Math.min(text.length, open + 400); at += 1) {
    const char = text[at]!;
    if (quote) {
      if (char === '\\') at += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
    else if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) {
      depth -= 1;
      if (depth === 0) return [...parts, text.slice(start, at)].map((part) => part.trim());
    } else if (char === ',' && depth === 1) {
      parts.push(text.slice(start, at));
      start = at + 1;
    }
  }
  return undefined;
}

/**
 * Every environment variable name, file or directory path, and credential-file field the binary's JavaScript reads,
 * by shape, so no store depends on someone knowing to look for it:
 * - variables: every `.env` access whatever its receiver: `process.env.NAME`, `process?.env?.["NAME"]`,
 *   `globalThis.process?.env`, `Bun.env` and `import.meta.env` alike, any other object's `env`, an alias bound to one
 *   (`r = process.env`, `{ env: r } = process`) or names destructured from one (env-shaped members only, past the process's
 *   own), an index resolved to a string constant or to the string array a callback or
 *   loop walks, the AWS SDK's `environmentVariableSelector`, a prefix an environment scan tests (`NAME*`), and the
 *   names OpenCode's integration catalog declares (`type: "env"`);
 * - paths: each join, resolve or read call's path, its literal segments kept and every other argument `*`; template
 *   literals and concatenations that build one; and absolute, home and system literals;
 * - fields: snake-case members and option keys that name a file or carry a credential term (`key_path`, `output_file`,
 *   `client_secret`), the shape a credential file's own fields take.
 */
export function sweepOpenCodeBinary(text: string): Readonly<{ found: OpenCodeSweep; evidence: OpenCodeSweepEvidence }> {
  const found = { variables: {} as Record<string, number>, paths: {} as Record<string, number>, fields: {} as Record<string, number> };
  const evidence = { variables: {} as Record<string, string>, paths: {} as Record<string, string>, fields: {} as Record<string, string> };
  const record = (kind: keyof typeof found, item: string, chunk: string, at: number) => {
    found[kind][item] = (found[kind][item] ?? 0) + 1;
    evidence[kind][item] ??= chunk.slice(Math.max(0, at - 40), at + 80).replace(/[^\x20-\x7e]/gu, ' ');
  };
  for (const chunk of openCodeBinaryModules(text)) {
    const constants = new Map<string, string[]>();
    for (const match of chunk.matchAll(new RegExp(String.raw`(?<![\w$.])(${IDENT}(?:\.${IDENT})?)\s*=\s*(?:${STRING})`, 'gu'))) {
      constants.set(match[1]!, [...constants.get(match[1]!) ?? [], literalOf(match, 2)]);
    }
    const arrays = new Map<string, string[]>();
    for (const match of chunk.matchAll(new RegExp(String.raw`(?<![\w$.])(${IDENT})\s*=\s*\[((?:\s*"[^"\\\n]{1,80}"\s*,?)+)\]`, 'gu'))) {
      arrays.set(match[1]!, [...match[2]!.matchAll(/"([^"]+)"/gu)].map((entry) => entry[1]!));
    }
    // An alias of the process environment reads it anywhere in its module; one of another receiver's `env`, or bound by
    // destructuring, only within its minified scope, or every one-letter name in the module would count.
    const aliases = new Map<string, number[] | undefined>();
    const bind = (name: string, at: number | undefined) => {
      const scopes = aliases.has(name) ? aliases.get(name) : [];
      aliases.set(name, scopes === undefined || at === undefined ? undefined : [...scopes, at]);
    };
    for (const match of chunk.matchAll(new RegExp(String.raw`(?<![\w$.])(${IDENT})\s*=\s*(?:typeof\s+${IDENT}\s*[<>!=]=?=?\s*"\w+"\s*\?\s*)?(?:(${DIRECT_ENV})|${ANY_ENV})(?![.[\w$(])`, 'gu'))) {
      bind(match[1]!, match[2] === undefined ? match.index : undefined);
    }
    for (const match of chunk.matchAll(new RegExp(String.raw`\{(?:[^{}=]{0,200},)?\s*env(?:\s*:\s*(${IDENT}))?\s*(?:,[^{}=]{0,200})?\}\s*=\s*${IDENT}(?:\??\.${IDENT})*(?![.[\w$(])`, 'gu'))) {
      bind(match[1] ?? 'env', match.index);
    }
    const envs: readonly Readonly<{ env: string; direct: boolean; scopes?: readonly number[] }>[] = [{ env: DIRECT_ENV, direct: true }, { env: ANY_ENV, direct: false },
      ...[...aliases].map(([alias, scopes]) => ({ env: alias.replace(/\$/gu, '\\$'), direct: false, ...(scopes ? { scopes } : {}) }))];
    envs.forEach(({ env, direct, scopes }) => {
      const reads = (pattern: string) => [...chunk.matchAll(new RegExp(pattern, 'gu'))]
        .filter((match) => !scopes || scopes.some((at) => match.index > at && match.index - at <= ALIAS_SCOPE));
      for (const match of reads(String.raw`(?<![\w$.])${env}\??\.(${IDENT})`)) {
        if (direct || ENV_SHAPED.test(match[1]!)) record('variables', match[1]!, chunk, match.index);
      }
      for (const match of reads(String.raw`(?<![\w$.])${env}(?:\?\.)?\[\s*(?:${STRING})\s*\]`)) {
        if (direct || ENV_SHAPED.test(literalOf(match, 1))) record('variables', literalOf(match, 1), chunk, match.index);
      }
      for (const match of reads(String.raw`\{([^{}]{1,400})\}\s*=\s*${env}(?![.[\w$(])`)) {
        for (const name of match[1]!.split(',').map((entry) => entry.split(/[:=]/u)[0]!.trim().replace(/^["']|["']$/gu, ''))) {
          if (direct ? new RegExp(String.raw`^${IDENT}$`, 'u').test(name) : ENV_SHAPED.test(name)) record('variables', name, chunk, match.index);
        }
      }
      for (const match of reads(String.raw`(?<![\w$.])${env}(?:\?\.)?\[(${IDENT}(?:\.${IDENT})?)\]`)) {
        const ident = match[1]!;
        const window = chunk.slice(Math.max(0, match.index - 160), match.index);
        const walked = [
          ...[...window.matchAll(new RegExp(String.raw`(${IDENT})\.(?:some|find|map|filter|forEach|every|flatMap)\(\(?${ident.replace(/\$/gu, '\\$')}\)?\s*=>`, 'gu'))]
            .flatMap((walk) => arrays.get(walk[1]!) ?? []),
          ...[...window.matchAll(new RegExp(String.raw`\[((?:\s*"[^"\\\n]{1,80}"\s*,?)+)\]\.(?:some|find|map|filter|forEach|every|flatMap)\(\(?${ident.replace(/\$/gu, '\\$')}\)?\s*=>`, 'gu'))]
            .flatMap((walk) => [...walk[1]!.matchAll(/"([^"]+)"/gu)].map((entry) => entry[1]!)),
          ...[...window.matchAll(new RegExp(String.raw`for\s*\(\s*(?:const|let|var)\s+${ident.replace(/\$/gu, '\\$')}\s+of\s+(${IDENT})`, 'gu'))]
            .flatMap((walk) => arrays.get(walk[1]!) ?? []),
        ];
        for (const name of [...constants.get(ident) ?? [], ...walked]) if (ENV_SHAPED.test(name)) record('variables', name, chunk, match.index);
      }
      for (const match of reads(String.raw`"(${IDENT})"\s+in\s+${env}(?![\w$.])`)) {
        if (direct || ENV_SHAPED.test(match[1]!)) record('variables', match[1]!, chunk, match.index);
      }
    });
    for (const match of chunk.matchAll(new RegExp(String.raw`environmentVariableSelector\s*:\s*\(?\s*(${IDENT})\s*(?:,[^)]*)?\)?\s*=>`, 'gu'))) {
      const body = chunk.slice(match.index + match[0].length, match.index + match[0].length + 300).split('configFileSelector')[0]!;
      const param = match[1]!.replace(/\$/gu, '\\$');
      const names = [...[...body.matchAll(new RegExp(String.raw`(?<![\w$.])${param}\[(${IDENT})\]`, 'gu'))].flatMap((key) => constants.get(key[1]!) ?? []),
        ...[...body.matchAll(new RegExp(String.raw`(?<![\w$.])${param}\[\s*(?:${STRING})\s*\]`, 'gu'))].map((key) => literalOf(key, 1)),
        ...[...body.matchAll(new RegExp(String.raw`(?<![\w$.])${param}\.(${IDENT})`, 'gu'))].map((key) => key[1]!)];
      for (const name of names) if (/^[A-Z][A-Z0-9_]*$/u.test(name)) record('variables', name, chunk, match.index);
    }
    for (const match of chunk.matchAll(/Object\.(?:keys|entries)\(\s*(?:[\w$.]*\.)?env\s*\)/gu)) {
      const window = chunk.slice(match.index, match.index + 400);
      for (const prefix of window.matchAll(/startsWith\(\s*"([A-Za-z][\w]*)"\s*\)|\/\^([A-Za-z][A-Za-z0-9_]*)\/i?\.test/gu)) record('variables', `${prefix[1] ?? prefix[2]}*`, chunk, match.index);
    }
    for (const match of chunk.matchAll(/type:\s*"env"\s*,\s*names:\s*\[([^\]]*)\]/gu)) {
      for (const name of match[1]!.matchAll(/"([^"]+)"/gu)) record('variables', name[1]!, chunk, match.index);
    }
    // A name built from a template (`OTEL_EXPORTER_OTLP_${signal}_HEADERS`), and any credential-named literal, however it is read.
    for (const match of chunk.matchAll(/`([A-Z][A-Z0-9]*_[A-Z0-9_]*)\$\{[^}`]{1,40}\}([A-Z0-9_]*)`/gu)) record('variables', `${match[1]}*${match[2]}`, chunk, match.index);
    for (const match of chunk.matchAll(CREDENTIAL_NAMED)) record('variables', match[1]!, chunk, match.index);
    // A list of names a library walks or hands to a child process: three or more environment-shaped strings, beside
    // any list it spreads in (`["CLAUDE_CODE_OAUTH_TOKEN", ...GCe, ...]`), whose names count as the list's own.
    for (const match of chunk.matchAll(new RegExp(String.raw`\[((?:\s*(?:${LISTED_NAME})\s*,){2,}\s*(?:${LISTED_NAME})\s*)\]`, 'gu'))) {
      const names = [...match[1]!.matchAll(/"([^"]+)"/gu)].map((name) => name[1]!);
      if (names.length < 3) continue;
      const spread = [...match[1]!.matchAll(/\.\.\.([\w$]+)/gu)].flatMap((name) => arrays.get(name[1]!) ?? []).filter((name) => ENV_SHAPED.test(name));
      for (const name of [...names, ...spread]) record('variables', name, chunk, match.index);
    }
    // A call's path: each argument a literal segment, a template's (`${…}` as `*`), a constant's, or `*`.
    const calls = new Set<number>();
    const pathOf = (open: number, named: boolean) => {
      if (calls.has(open)) return;
      calls.add(open);
      const args = callArguments(chunk, open);
      if (!args || (named && chunk.slice(Math.max(0, open - 4), open) === 'join' && args.length < 2)) return;
      const segments = args.map((arg) => {
        const literal = new RegExp(String.raw`^(?:${STRING})$`, 'u').exec(arg) ?? /^`([^`\\]*)`$/u.exec(arg);
        if (literal) return literalOf(literal, 1).replace(/\$\{[^}]*\}/gu, '*');
        const constant = constants.get(arg);
        return constant?.length === 1 ? constant[0]! : '*';
      });
      const literals = segments.filter((segment) => segment !== '*');
      if (literals.length === 0 || !literals.every((segment) => SEGMENT.test(segment.replaceAll('/', '').replaceAll('*', '')))) return;
      if (args.length === 1 && !/[./~]/u.test(literals[0]!)) return;
      record('paths', segments.join('/').replace(/\/+/gu, '/'), chunk, open);
    };
    for (const match of chunk.matchAll(new RegExp(PATH_CALLS, 'gu'))) pathOf(match.index + match[0].length - 1, true);
    for (const match of [...chunk.matchAll(PATH_LITERAL), ...chunk.matchAll(PATH_TEMPLATE)]) {
      // The call enclosing the literal: the nearest unmatched `(` before it, at most 200 characters back.
      let depth = 0;
      for (let at = match.index - 1; at >= Math.max(0, match.index - 200); at -= 1) {
        const char = chunk[at]!;
        if (char === ')') depth += 1;
        else if (char === '(' && depth-- === 0) {
          if (/[\w$]$/u.test(chunk.slice(0, at))) pathOf(at, false);
          break;
        }
      }
    }
    for (const match of chunk.matchAll(/`\$\{[^}`]{1,60}\}(\/[^`\\\n]{1,120})`/gu)) {
      const path = `*${match[1]!.replace(/\$\{[^}]*\}/gu, '*')}`;
      if (/^[\w@.%+~*/-]+$/u.test(path)) record('paths', path, chunk, match.index);
    }
    for (const match of chunk.matchAll(/\+\s*"(\/[\w@.%+-][\w@.%+/-]*)"/gu)) {
      if (/(?:^|\/)\.[\w]|\.\w{2,5}$/u.test(match[1]!)) record('paths', `*${match[1]}`, chunk, match.index);
    }
    for (const match of chunk.matchAll(new RegExp(String.raw`(?:${STRING})`, 'gu'))) {
      const literal = literalOf(match, 1);
      if (/^(?:~\/|\/etc\/|\/var\/|\/proc\/|\/sys\/|\/usr\/|\/opt\/|\/run\/|\/Library\/|\/\.[\w]|%[A-Z]+%)/u.test(literal)) record('paths', literal, chunk, match.index);
    }
    for (const match of chunk.matchAll(/(?:\.get\(\s*"|\[\s*"|\??\.)([a-z][a-z0-9_]*)/gu)) {
      if (FIELD.test(match[1]!) && FIELD_KIND.test(match[1]!)) record('fields', match[1]!, chunk, match.index);
    }
  }
  return { found, evidence };
}
