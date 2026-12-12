import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parse, type TomlTable } from 'smol-toml';

import { parseCodexToml, type CodexTomlDocument } from '../src/node/tomlDocument.js';

const specification = 'https://toml.io/en/v1.1.0#';
const valid = {
  'keys': [
    'bare = 1', '"two words" = 2', "'' = 3", 'a . "b c". d = 4',
    'a.b = 1\na.c = 2', 'constructor.__proto__ = "fixture"', '"null" = 0',
  ],
  'string': [
    'a = ""', "a = ''", String.raw`x = "\t\b\n\r\f\"\\\uD7FF\U0010FFFF"`, "a = 'literal\\uD800'",
    'a = """\r\nfirst\\ \t\r\n\r\n second\r\nthird"""', "a = '''\nfirst\r\nsecond'''",
    'a = """one""two"""""', "a = '''one''two'''''", 'a = "first\u2028second\u2029"',
  ],
  'integer': [
    'a = +1_000', 'a = -0', 'a = 0xDEAD_BEEF', 'a = 0o7_5_5', 'a = 0b01_01',
    'a = -9223372036854775808', 'a = 9223372036854775807',
  ],
  'float': ['a = +1.0e-2', 'a = -0.0', 'a = 1e1_0', 'a = +inf', 'a = -inf', 'a = -nan', 'a = 1_0.0_1'],
  'offset-date-time': ['a = 1979-05-27T07:32:00Z', 'a = 1979-05-27 07:32:00.7-07:00', 'a = 2000-02-29t00:00:00z'],
  'local-date-time': ['a = 1979-05-27T07:32:00', 'a = 1979-05-27 07:32:00.1234567890123'],
  'local-date': ['a = 2024-02-29'],
  'local-time': ['a = 09:10:11.0123456789123'],
  'array': ['a = [\n  1, # comment\u2028\n  "fixture",\n  {},\n  [1, 2],\n]', 'a = [[], [], {}]'],
  'table': ['[a.b.c]\ns=1\n[a]\nu=2\n[a.b]\nv=3', 'a.b = 1\n[a.c]\nd = 2'],
  'inline-table': ['a = { a.b = 1, a.c = "fixture", b = {nested = false} }', 'a = {b = [1,\n2,\n]}'],
  'array-of-tables': ['[[a]]\nx=1\n[a.child]\nx=2\n[[a]]\nx=3\n[a.child]\nx=4', '[[a]]\n[[a.b]]\n[[a.b]]\n[[a]]\n[[a.b]]'],
} as const;

const toml11 = {
  'string': [String.raw`a = "\e"`, String.raw`a = "\x01"`],
  'local-date-time': ['a = 2000-01-01T12:01'],
  'local-time': ['a = 12:01'],
  'inline-table': ['a={ b=1, }', 'a={\n b=1\n}', 'a={ b=1 # comment\n}'],
} as const;

const invalid = {
  'spec': ['a=1 junk', 'a=1\rb=2', 'a=1\u2028b=2', 'a=1\ufeff', 'a=1 b=2'],
  'comment': ['a=1 # \x00', 'a=1 # \x7f', 'a=1 # text\rstill comment'],
  'keys': ['a.m=1\na.m=2', 'a=1\n"a"=2', 'a=1\na.b=2', 'a..b=1', 'a. = 1', 'é=1', '.a=1', '""=1\n\'\'=2'],
  'string': [
    'a = "unterminated', "a = 'unterminated", 'a = "unescaped\u0008"', 'a = "unescaped\r"', 'a = "\n"',
    "a = '''unescaped\u007f'''", 'a = """unescaped\r"""', "a = '''unescaped\u0000'''",
    String.raw`a = "\uD800"`, String.raw`a = "\U00110000"`,
    String.raw`a = "\u123"`, String.raw`a = "\q"`, 'a = """\\  text"""', 'a = """six""""""',
  ],
  'integer': ['a = +01', 'a = 0x', 'a = +0x1', 'a = 0b2', 'a = 0o8', 'a = 0x_1', 'a = 1__2', 'a = 1_', 'a = 9223372036854775808'],
  'float': ['a = 1.', 'a = .1', 'a = 01.2', 'a = 1e', 'a = 1e_1', 'a = 1._0', 'a = 1.0e+_2', 'a = NaN'],
  'offset-date-time': ['a = 2000-00-01T12:00:00Z', 'a = 1900-02-29T12:00:00Z', 'a = 2000-01-01T24:00:00Z',
    'a = 2000-01-01T23:59:61Z', 'a = 2000-01-01T23:58:00+00:60'],
  'local-date-time': ['a = 2000-01-01T12:00:00.'],
  'local-date': ['a = 2023-02-29', 'a = 2023-01-00'],
  'local-time': ['a = 12:60:00', 'a = 12:00:00.'],
  'array': ['a=[,1]', 'a=[1 2]', 'a=[1,,2]', 'a=[1,', 'a=[1\n2]'],
  'table': ['[a]\nx=1\n[a]\ny=2', 'a.b=1\n[a]', 'a={b=1}\n[a.c]', '[a.b.c]\n[a]\nb.x=1\n[a.b]', '[a.b]\n[a]\nb.x=1'],
  'inline-table': ['a={ b=1, b=2 }',
    'a={ b={} }\na.b.c=1', 'a={ b.c=1, b={d=1} }'],
  'array-of-tables': ['a=[]\n[[a]]', '[a]\n[[a]]', '[[a]]\n[a]', '[a.b]\n[[a]]', '[[a]]\n[a.b]\n[[a.b]]'],
} as const;

const wrappers = (body: string): string[] => ['', '# header\u2028\u2029\u0085\n', 'root = [1, 2]\n'].flatMap((prefix) =>
  ['', '\n# end\u2060', '\n\n'].flatMap((suffix) =>
    [prefix + body + suffix, (prefix + body + suffix).replace(/(?<!\r)\n/gu, '\r\n')]));

const options = { integersAsBigInt: 'asNeeded' } as const;

function accepted<T>(run: () => T): T | undefined {
  try { return run(); }
  catch { return undefined; }
}

function checkSpellings(document: CodexTomlDocument): number {
  const walk = (owner: object): number => Object.entries(owner).reduce((count, [name, value]) => {
    if (value !== null && typeof value === 'object' && !(value instanceof Date)) return count + walk(value);
    const spelling = document.stringAt(owner, name);
    if (spelling === undefined) {
      assert.notEqual(typeof value, 'string', 'No authored position for ' + name);
      return count;
    }
    const quote = spelling.syntax === 'literal' ? "'" : '"';
    const delimiter = spelling.multiline ? quote.repeat(3) : quote;
    const authored = 'value = ' + delimiter + (spelling.multiline ? '\n' : '') + spelling.raw + delimiter;
    const parsed = parse(authored.replace(/\r\n/gu, '\n'), options);
    assert.equal(parsed.value, value, JSON.stringify(authored));
    return count + 1;
  }, 0);
  return walk(document.root);
}

test('the provider matches the TOML 1.1 corpus and retains decoded values and authored spellings', (t) => {
  let compared = 0;
  let spellings = 0;
  let additions = 0;
  const providerDifferences: string[] = [];
  const libraryDifferences = new Map<string, number>();
  const check = (section: string, body: string, text: string, shouldAccept: boolean) => {
    const canonical = text.replace(/\r\n/gu, '\n');
    const reference = accepted<TomlTable>(() => parse(canonical, options));
    const raw = accepted<TomlTable>(() => parse(text, options));
    const observed = accepted(() => parseCodexToml(text));
    assert.equal(reference === undefined, raw === undefined, 'normalization changed acceptance: ' + JSON.stringify(text));
    const example = specification + section + ' ' + JSON.stringify(text);
    if ((observed !== undefined) !== shouldAccept) providerDifferences.push(example);
    if (observed !== undefined && shouldAccept) {
      assert.deepEqual(observed.root, reference, example);
      spellings += checkSpellings(observed);
    }
    if ((reference !== undefined) !== shouldAccept) {
      const key = section + ' ' + JSON.stringify(body);
      libraryDifferences.set(key, (libraryDifferences.get(key) ?? 0) + 1);
    }
    compared++;
  };
  for (const [section, bodies] of Object.entries(valid)) for (const body of bodies) for (const text of wrappers(body)) {
    check(section, body, text, true);
  }
  for (const [section, bodies] of Object.entries(toml11)) for (const body of bodies) for (const text of wrappers(body)) {
    check(section, body, text, true);
    additions++;
  }
  for (const [section, bodies] of Object.entries(invalid)) for (const body of bodies) for (const text of wrappers(body)) {
    check(section, body, text, false);
  }
  for (const separator of ['\u2028', '\u2029', '\u0085', '\u001c', '\u001d', '\u001e', '\u001f', '\v', '\f']) {
    const text = 'a=1 # ' + separator + ' fixture\n';
    check('comment', text, text, /[\u2028\u2029\u0085]/u.test(separator));
  }
  t.diagnostic(compared + ' TOML 1.1 corpus inputs, including ' + additions + ' TOML 1.1 additions, and ' + spellings + ' authored spellings');
  const mismatches = [...libraryDifferences.values()].reduce((total, count) => total + count, 0);
  t.diagnostic(mismatches + ' smol-toml acceptance differences: ' + JSON.stringify(Object.fromEntries(libraryDifferences)));
  assert.equal(providerDifferences.length, 0, providerDifferences.join('\n'));
});

// toml_parser's lexer skips one leading UTF-8 byte-order mark. TOML 1.1, Offset Date-Time, Local Date-Time and Local
// Time take RFC 3339's time-second, 00 to 60 (RFC 3339 section 5.6), which smol-toml's Date decoding refuses.
const decodedAs = (body: string, decoded: string) => [body, decoded] as const;
const beyondLibrary = {
  accepted: [
    decodedAs('a = 1979-05-27T23:59:60Z', 'a = 1979-05-27T23:59:59Z'),
    decodedAs('a = 1979-05-27 23:59:60.999-07:00', 'a = 1979-05-27 23:59:59.999-07:00'),
    decodedAs('a = 1990-12-31T23:59:60', 'a = 1990-12-31T23:59:59'),
    decodedAs('a = 23:59:60', 'a = 23:59:59'),
    decodedAs('a = [00:00:60, { b = 2016-12-31t23:59:60z }]', 'a = [00:00:59, { b = 2016-12-31t23:59:59z }]'),
    decodedAs('a = "23:59:60"\nb = \'\'\'12:00:60\'\'\'\nc = 00:00:60 # 23:59:60', 'a = "23:59:60"\nb = \'\'\'12:00:60\'\'\'\nc = 00:00:59 # 23:59:60'),
    decodedAs('a = """x\\"""23:59:60"""\nb = 23:59:60', 'a = """x\\"""23:59:60"""\nb = 23:59:59'),
  ],
  rejected: ['a = 1979-05-27T23:59:61Z', 'a = 23:59:600', 'a = 23:60:60', 'a = 24:00:60', 'a = 1979-05-27T23:59:60+00:60'],
  marked: ['\ufeffa = 1', '\ufeff# comment\na = "x"', '\ufeff[[t]]\nk = 1', '\ufeff\r\na = 1', '\ufeffa = 23:59:60'],
  misplaced: ['\ufeff\ufeffa = 1', 'a = 1\n\ufeff', ' \ufeffa = 1', '\ufeff\ufeff', '# comment\n\ufeffa = 1'],
} as const;

test('the provider accepts one leading byte-order mark and a leap second, as toml_parser does and smol-toml does not', (t) => {
  let compared = 0;
  for (const [body, decoded] of beyondLibrary.accepted) for (const text of wrappers(body)) {
    const expected = parse(wrappers(decoded)[wrappers(body).indexOf(text)]!.replace(/\r\n/gu, '\n'), options);
    assert.deepEqual(parseCodexToml(text).root, expected, JSON.stringify(text));
    assert.equal(accepted(() => parse(text, options)), undefined, 'smol-toml refuses ' + JSON.stringify(text));
    compared++;
  }
  for (const body of beyondLibrary.rejected) for (const text of wrappers(body)) {
    assert.throws(() => parseCodexToml(text), JSON.stringify(text));
    compared++;
  }
  for (const text of beyondLibrary.marked) {
    assert.deepEqual(parseCodexToml(text).root, parse(text.slice(1).replace('23:59:60', '23:59:59').replace(/\r\n/gu, '\n'), options), JSON.stringify(text));
    compared++;
  }
  for (const text of beyondLibrary.misplaced) {
    assert.throws(() => parseCodexToml(text), JSON.stringify(text));
    compared++;
  }
  t.diagnostic(compared + ' byte-order mark and leap second inputs');
});

test('the native TOML grammar admits 1.1 spellings and keeps exact multiquote and CRLF source text', () => {
  const text = 'a = { # comment\n b = "\\x41\\e",\n }\nclock = 12:34\n' +
    "key = '''\r\nfirst\r\nsecond'''''";
  const { root, stringAt } = parseCodexToml(text);
  assert.deepEqual(stringAt(root, 'key'), { text: "first\nsecond''", raw: "first\r\nsecond''", syntax: 'literal', multiline: true });
  assert.deepEqual({ ...root.a as object }, { b: 'A\u001b' });
});

test('strict scalar and lexical checks apply inside arrays, keys and inline tables', () => {
  const valid = 'records = [{ first = -9223372036854775808, last = 0x7fff_ffff_ffff_ffff,\n'
    + ' minute = 2000-02-29t12:34-07:00, text = "fixture\ufeff" # comment\ufeff\n}]\n';
  const { root } = parseCodexToml(valid);
  assert.deepEqual(root, parse(valid, options));
  const replacements = [
    ['-9223372036854775808', '-9223372036854775809'],
    ['0x7fff_ffff_ffff_ffff', '0x8000_0000_0000_0000'],
    ['0x7fff_ffff_ffff_ffff', '0o1000000000000000000000'],
    ['0x7fff_ffff_ffff_ffff', '0b1' + '0'.repeat(63)],
    ['2000-02-29t12:34-07:00', '2024-04-31T12:34Z'],
    ['2000-02-29t12:34-07:00', '2024-02-29Z'],
    ['2000-02-29t12:34-07:00', '12:34Z'],
    ['2000-02-29t12:34-07:00', '12:60'],
    ['first', '"\\uD800\\uDC00"'],
    ['first', '"\\U0000DFFF"'],
    ['# comment\ufeff', '# comment\x1f'],
    ['-9223372036854775808', '-9223372036854775808\ufeff'],
    ['-9223372036854775808', '-9223372036854775808\u00a0'],
  ] as const;
  for (const [from, to] of replacements) {
    const invalid = valid.replace(from, to);
    assert.throws(() => parseCodexToml(invalid), JSON.stringify(invalid));
  }
});
