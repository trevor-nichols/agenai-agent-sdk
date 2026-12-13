// ------------------------------------------------------------------------------------------------
//                mcpReferenceSchemes.test.ts - Authorization first words and scheme values in MCP entries
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { set, unset, value, sources, header, env, configured, published, unsetB, u, v } from './support/mcpReferenceFixture.js';

// In Authorization and Proxy-Authorization the first word is the scheme whatever it is. Before
// references only a word under the floor or a genuine scheme name counts as one, and the value
// then learns nothing; any other first word may be a raw token, protected on its own and as the
// value it begins. A first word that is a reference leaves a value of references reference-only.
// Elsewhere only a genuine scheme counts, so `Bot` before a reference keeps the whole value
// protected. Each row: the entry, then what is printed with its expected display under an
// Authorization header and under an ordinary credential header (undefined: no rule decides it),
// then what Cursor sends for the entry from a file, where it expands a default up to its first `}`.

const long = 'tv0000mixed-value-0033';
const rawFirst = 'tv0000raw-first-0033';
const paddedFirst = 'tv0000raw-first-0033==';
const literalToken = 'tv0000literal-token-0033';
const defaultWord = 'tv0000default-word-0033';
type Shown = 'masked' | 'visible' | undefined;
const authorizationRows: readonly (readonly [string, readonly (readonly [string, Shown, Shown])[], string?])[] = [
  [`Bot ${u}`, [[`Bot ${u}`, 'visible', 'visible']]],
  [`Bot $${unset}`, [[`Bot $${unset}`, 'masked', 'masked']]],
  [`bot ${u}`, [[`bot ${u}`, 'visible', 'visible']]],
  [`SharedK ${u}`, [[`SharedK ${u}`, 'visible', 'visible']]],
  [`GenieKey ${u}`, [[`GenieKey ${u}`, 'masked', 'masked']]],
  [`SharedKey ${u}`, [[`SharedKey ${u}`, 'masked', 'masked']]],
  [`${long} ${u}`, [[`${long} ${u}`, 'masked', 'masked'], [long, 'masked', 'visible']]],
  [`${long} $${unset}`, [[`${long} $${unset}`, 'masked', 'masked'], [long, 'masked', 'visible']]],
  [`${long} ${u} ${v}`, [[`${long} ${u} ${v}`, 'masked', 'masked'], [long, 'masked', 'visible']]],
  [`${paddedFirst} ${u}`, [[`${paddedFirst} ${u}`, 'masked', 'masked'], [paddedFirst, 'masked', 'visible']]],
  [`${paddedFirst} ${literalToken}`, [[paddedFirst, 'masked', 'visible']]],
  [`${paddedFirst} fx-first fx-second`, [[paddedFirst, 'masked', 'visible']]],
  [`${long} \${${unset}:-${v}}`, [[`${long} \${${unset}:-${v}}`, 'masked', 'masked'], [long, 'masked', 'visible']], `${long} ${v}`],
  [`Negotiate ${u}`, [[`Negotiate ${u}`, 'visible', 'visible']]],
  // The README's one list: the IANA registry with AWS4-HMAC-SHA256 and Signature; Api-Token is not on it.
  [`Signature ${u}`, [[`Signature ${u}`, 'visible', 'visible']]],
  [`AWS4-HMAC-SHA256 ${u}`, [[`AWS4-HMAC-SHA256 ${u}`, 'visible', 'visible']]],
  [`Api-Token ${u}`, [[`Api-Token ${u}`, 'masked', 'masked']]],
  [`${rawFirst} tok-a0000000 tok-b0000000`, [[`${rawFirst} tok-a0000000 tok-b0000000`, 'masked', 'masked'], [rawFirst, 'masked', 'visible']]],
  [`SCRAM-SHA-256 ${u}`, [[`SCRAM-SHA-256 ${u}`, 'visible', 'visible']]],
  [`Bearer ${u}`, [[`Bearer ${u}`, 'visible', 'visible']]],
  [`Bearer ${u} ${v}`, [[`Bearer ${u} ${v}`, 'visible', 'visible']]],
  [u, [[u, 'visible', 'visible']]],
  [`${u}${v}`, [[`${u}${v}`, 'visible', 'visible']]],
  [`\${${unset}:-${v}}`, [[`\${${unset}:-${v}}`, 'visible', 'visible']], v],
  [`${u} ${v}`, [[`${u} ${v}`, 'visible', 'visible']]],
  [`$${unset} ${v}`, [[`$${unset} ${v}`, 'masked', 'masked']]],
  [`Bot ${u} ${v}`, [[`Bot ${u} ${v}`, 'visible', 'visible']]],
  [`Bot \${${unset}:-${v}}`, [[`Bot \${${unset}:-${v}}`, 'visible', 'visible']], `Bot ${v}`],
  [`Bot \${${unset}:-\${${unsetB}:-}}`, [[`Bot \${${unset}:-\${${unsetB}:-}}`, 'visible', 'visible']], `Bot \${${unsetB}:-}`],
  [`Bot \${${unset}:-${defaultWord}}`, [[`Bot \${${unset}:-${defaultWord}}`, 'masked', 'masked'], [defaultWord, 'masked', 'masked']], `Bot ${defaultWord}`],
  [`Bot ${literalToken}`, [[`Bot ${literalToken}`, 'masked', 'masked'], [literalToken, 'masked', undefined], ['Bot', 'visible', 'visible']]],
  [`${rawFirst} ${literalToken}`, [[`${rawFirst} ${literalToken}`, 'masked', 'masked'], [literalToken, 'masked', undefined],
    [rawFirst, 'masked', 'visible']]],
  [`${u} ${literalToken}`, [[`${u} ${literalToken}`, 'masked', 'masked'], [literalToken, 'masked', undefined]]],
  ['tv0000literal-value-0033', [['tv0000literal-value-0033', 'masked', 'masked']]],
];

for (const source of sources) test(`a ${source} MCP server judges an Authorization header's first word by HTTP's grammar and the floor`, async (t) => {
  for (const name of ['Authorization', 'Proxy-Authorization', 'authorization', 'X-Api-Token']) {
    for (const [entry, printed, expanded] of authorizationRows) await t.test(`${name}: ${entry}`, async (row) => {
      const { workspace, options } = await configured(row, source, header(name, entry));
      const sent = source === 'inline' || expanded === undefined ? entry : expanded;
      const lines = printed.map(([text]) => `entry=${text === entry ? sent : text};\n`);
      const shown = (await published(lines.join(''), workspace, options)).split(/(?<=\n)/u);
      assert.equal(shown.length, lines.length);
      for (const [index, [text, atAuthorization, elsewhere]] of printed.entries()) {
        const expected = name === 'X-Api-Token' ? elsewhere : atAuthorization;
        const value = text === entry ? sent : text;
        if (expected === 'visible') assert.equal(shown[index], lines[index], value);
        if (expected === 'masked') assert.ok(!shown[index]!.includes(value) && shown[index]!.includes('[REDACTED]'), `${value}: ${shown[index]}`);
      }
    });
  }
});

// A first word that is a reference is judged by the variable rules, expanded or not, never as a raw
// token: a variable with an ordinary name holding only the scheme word stays unlearned at any
// length, and the literal token after it is protected alone.
for (const source of sources) test(`a ${source} MCP server's Authorization first word that is a reference is no raw token`, async (t) => {
  const { workspace, options } = await configured(t, source, header('Authorization', `\${${set}} ${literalToken}`));
  assert.equal(await published(`word=${value};\ntoken=${literalToken};\n`, workspace, options), `word=${value};\ntoken=[REDACTED];\n`);
});

// Reference syntax is judged only in text the user configured (item 6; MS011's round 13): a value
// Cursor substitutes from the environment it inherited is learned whole whatever its shape, under an
// ordinary variable name too. An inline server expands nothing, so there the configured reference
// is passed on unexpanded and keeps the reference-only rule.
const shaped = 'MS010_REFERENCE_SHAPED';
for (const source of sources) test(`a ${source} mixed MCP value learns the substituted bytes separately from the assembled value`, async (t) => {
  const fallbackWord = 'fixture-inner-default-0000';
  const input = '${MS010_INNER_UNSET:-' + fallbackWord + '}';
  const assembled = 'prefix-' + input + '-suffix';
  const configuredValue = 'prefix-${env:' + shaped + '}-suffix';
  for (const [name, server] of [
    ['Authorization', header('Authorization', configuredValue)],
    ['Proxy-Authorization', header('Proxy-Authorization', configuredValue)],
    ['X-Auth-Mode', header('X-Auth-Mode', configuredValue)],
    ['X-Note', header('X-Note', configuredValue)],
    ['API_AUTH', env('API_AUTH', configuredValue)],
    ['LABEL', env('LABEL', configuredValue)],
  ] as const) await t.test(name, async (row) => {
    const previous = process.env[shaped];
    process.env[shaped] = input;
    row.after(() => { if (previous === undefined) delete process.env[shaped]; else process.env[shaped] = previous; });
    const { workspace, options } = await configured(row, source, server);
    const text = `Echo ${input}, then ${assembled}. Leave ${fallbackWord} visible.\n`;
    const expected = source === 'inline' ? text : `Echo [REDACTED], then [REDACTED]. Leave ${fallbackWord} visible.\n`;
    assert.equal(await published(text, workspace, options), expected);
  });
});

for (const source of sources) test(`a ${source} MCP server learns a value substituted from the environment whole, whatever its shape`, async (t) => {
  for (const inherited of ['$TEST_VALUE_0000', '${TEST_VALUE_0000}', 'Bearer ${TEST_VALUE_0000}']) for (const name of ['Authorization', 'X-Api-Token']) {
    await t.test(`${name}: \${${shaped}} holding ${inherited}`, async (row) => {
      const prior = process.env[shaped];
      process.env[shaped] = inherited;
      row.after(() => { if (prior === undefined) delete process.env[shaped]; else process.env[shaped] = prior; });
      const { workspace, options } = await configured(row, source, header(name, '${' + shaped + '}'));
      assert.equal(await published(`value ${inherited}\n`, workspace, options), source === 'inline' ? `value ${inherited}\n` : 'value [REDACTED]\n');
    });
  }
});

// A raw first word counts as no scheme prefix under D56, so a cut is measured against half the
// whole value (24 of 47 characters here, 23 of 45), never half its token (33 of 45), and the
// first word is masked on its own wherever the cut falls.
for (const source of sources) test(`a ${source} MCP server's raw Authorization first word is no scheme prefix where the text is cut`, async (t) => {
  for (const [entry, cut, shown] of [
    [`${long} ${u}`, `${long} ${u}`.slice(0, 27), '[REDACTED]'],
    [`${long} ${u}`, `${long} `, '[REDACTED] '],
    [`${long} ${u}`, long, '[REDACTED]'],
    [`${rawFirst} ${literalToken}`, `${rawFirst} ${literalToken.slice(0, 9)}`, '[REDACTED]'],
    [`${rawFirst} ${literalToken}`, `${rawFirst} `, '[REDACTED] '],
  ] as const) await t.test(`${entry} cut to ${cut.length}`, async (row) => {
    const { workspace, options } = await configured(row, source, header('Authorization', entry));
    assert.equal(await published(`header: ${cut}`, workspace, options), `header: ${shown}`);
  });
});

// The scheme of an environment value is decided on its trimmed value, so its token alone is
// protected however the value is padded.
for (const source of sources) test(`a ${source} MCP server's padded environment scheme value protects its token alone`, async (t) => {
  for (const [name, entry, token] of [
    ['API_AUTH', ' Bearer tv-0000-padded-token ', 'tv-0000-padded-token'],
    ['LABEL', '\tBearer tv-0000-padded-sixteen\n', 'tv-0000-padded-sixteen'],
  ] as const) await t.test(name, async (row) => {
    const { workspace, options } = await configured(row, source, env(name, entry));
    assert.equal(await published(`token=${token};\n`, workspace, options), 'token=[REDACTED];\n');
  });
});

// A variable Cursor marks secret keeps its trimmed form at any length.
for (const source of ['plugin', 'marketplace'] as const) test(`a short Cursor-marked ${source} variable is protected trimmed too`, async (t) => {
  const prior = process.env.MS010_REFERENCE_SECRET_SHORT;
  process.env.MS010_REFERENCE_SECRET_SHORT = ' ab12cd ';
  t.after(() => { if (prior === undefined) delete process.env.MS010_REFERENCE_SECRET_SHORT; else process.env.MS010_REFERENCE_SECRET_SHORT = prior; });
  const { workspace, options } = await configured(t, source, env('LABEL', '${MS010_REFERENCE_SECRET_SHORT}'));
  assert.equal(await published('value=ab12cd;\n', workspace, options), 'value=[REDACTED];\n');
});
