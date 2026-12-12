// ------------------------------------------------------------------------------------------------
//                mcpReferences.test.ts - Reference syntax Cursor expands, and syntax it passes literally
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { set, unset, value, fallback, type Source, sources, forms, header, env, clientSecret, configured, published, u, v } from './support/mcpReferenceFixture.js';

for (const source of sources) test(`reference syntax in a ${source} MCP server: unexpanded syntax is never learned, a value Cursor expands is`, async (t) => {
  for (const form of forms) await t.test(form.name, async (row) => {
    const { workspace, options } = await configured(row, source, header('X-Api-Key', form.reference));
    const text = `reference ${form.reference} value ${form.printed} end\n`;
    // A non-empty default is literal text, judged like any literal under the entry's name.
    const learned = form.printed === fallback || (form.expanded && source !== 'inline');
    const shownReference = form.name === '$NAME' ? '[REDACTED]'
      : form.printed === fallback ? form.reference.replace(fallback, '[REDACTED]') : form.reference;
    assert.equal(await published(text, workspace, options), `reference ${shownReference} value ${learned ? '[REDACTED]' : form.printed} end\n`);
  });
});

// Unbraced dollar-prefixed text is literal. A written default is judged as literal text after
// every operator, whether it appears beside literal text or Cursor substitutes it.
const dollarSecret = '$ecretTestValue0000';
const mixed = dollarSecret + ' ${' + unset + '}';
const literalForms: readonly { name: string; reference: string; printed: string; shown: (source: Source) => string }[] = [
  { name: 'a lower-case $name', reference: dollarSecret, printed: dollarSecret, shown: () => '[REDACTED]' },
  { name: 'literal text beside a reference', reference: mixed, printed: mixed, shown: () => '[REDACTED]' },
  ...['-', ':=', ':?'].map((operator) => ({
    name: '${NAME' + operator + 'default}', reference: '${' + unset + operator + fallback + '}', printed: fallback,
    shown: () => '${' + unset + operator + '[REDACTED]}',
  })),
  { name: 'a :- default beside literal text', reference: 'tv-0000-prefix ${' + unset + ':-' + fallback + '}', printed: fallback,
    shown: (source) => source === 'inline' ? '[REDACTED]' : 'tv-0000-prefix ${' + unset + ':-[REDACTED]}' },
];

for (const source of sources) test(`literal text in a ${source} MCP server's reference syntax is protected, printed alone included`, async (t) => {
  for (const form of literalForms) await t.test(form.name, async (row) => {
    const { workspace, options } = await configured(row, source, header('X-Api-Key', form.reference));
    const text = `reference ${form.reference} value ${form.printed} end\n`;
    assert.equal(await published(text, workspace, options), `reference ${form.shown(source)} value [REDACTED] end\n`);
  });
});

// A literal shaped like a bare $NAME is a secret under a credential-term name or CLIENT_SECRET;
// reference syntax alone, also after a genuine scheme word, is none; an expanded default under an
// ordinary name is an ordinary literal; a variable's value under an ordinary name stays protected.
const entries = [
  { name: 'env DB_PASSWORD: $Summer2024', server: env('DB_PASSWORD', '$Summer2024'), printed: '$Summer2024', hidden: true },
  { name: 'header X-Api-Key: $k3yAbcdef0123456789', server: header('X-Api-Key', '$k3yAbcdef0123456789'), printed: '$k3yAbcdef0123456789', hidden: true },
  { name: 'env DB_PASSWORD: $Correct $Horse', server: env('DB_PASSWORD', '$Correct $Horse'), printed: '$Correct $Horse', hidden: true },
  { name: 'env DB_PASSWORD: ${UNSET}', server: env('DB_PASSWORD', '${' + unset + '}'), printed: '${' + unset + '}', hidden: false },
  // Whitespace between references is no literal text, and no length test applies to a reference's spelling.
  { name: 'env DB_PASSWORD: ${UNSET} ${UNSET_B}', server: env('DB_PASSWORD', '${' + unset + '} ${MS010_REFERENCE_UNSET_B}'),
    printed: '${' + unset + '} ${MS010_REFERENCE_UNSET_B}', hidden: false },
  { name: 'env LABEL: ${SET}', server: env('LABEL', '${' + set + '}'), printed: value, hidden: (source: Source) => source !== 'inline' },
  { name: 'auth CLIENT_SECRET: ${UNSET}', server: clientSecret('${' + unset + '}'), printed: '${' + unset + '}', hidden: false },
  { name: 'auth CLIENT_SECRET: $Summer2024', server: clientSecret('$Summer2024'), printed: '$Summer2024', hidden: true },
  { name: 'Authorization: Bearer ${UNSET}', server: header('Authorization', 'Bearer ${' + unset + '}'), printed: 'Bearer ${' + unset + '}', hidden: false },
  { name: 'Authorization: Bearer ${UNSET}, the reference', server: header('Authorization', 'Bearer ${' + unset + '}'), printed: '${' + unset + '}', hidden: false },
  { name: 'X-Note: ${UNSET:-default}', server: header('X-Note', '${' + unset + ':-' + fallback + '}'), printed: fallback, hidden: false },
  // A credential-term variable's name protects only a default Cursor substitutes; inline servers expand nothing.
  { name: 'X-Note: ${MY_TOKEN:-default}', server: header('X-Note', '${MS010_REFERENCE_UNSET_TOKEN:-' + fallback + '}'), printed: fallback,
    hidden: (source: Source) => source !== 'inline' },
];

// A server may trim an environment value it reads, so the trimmed form is protected too.
for (const source of sources) test(`a ${source} MCP server's spaced credential environment value is protected trimmed too`, async (t) => {
  for (const [name, entry, trimmed] of [
    ['literal', ' tv-0000 spaced literal ', 'tv-0000 spaced literal'],
    ['default', '${' + unset + ':- tv-0000 spaced default }', 'tv-0000 spaced default'],
  ] as const) await t.test(name, async (row) => {
    const { workspace, options } = await configured(row, source, env('DB_PASSWORD', entry));
    assert.equal(await published(`entry=${trimmed};\n`, workspace, options), 'entry=[REDACTED];\n');
  });
});

for (const source of sources) test(`a ${source} MCP entry applies the single-token and genuine-scheme rules independently`, async (t) => {
  const short = 'inventory';
  const long = 'inventory-000000';
  const entries = [
    { name: 'X-Auth-Mode', entry: (value: string) => header('X-Auth-Mode', value), short: false, long: true },
    { name: 'API_AUTH', entry: (value: string) => env('API_AUTH', value), short: false, long: true },
    { name: 'X-Note', entry: (value: string) => header('X-Note', value), short: false, long: true },
    { name: 'LABEL', entry: (value: string) => env('LABEL', value), short: false, long: true },
    { name: 'Authorization', entry: (value: string) => header('Authorization', value), short: true, long: true },
    { name: 'Proxy-Authorization', entry: (value: string) => header('Proxy-Authorization', value), short: true, long: true },
  ];
  for (const entry of entries) for (const scheme of ['Token', 'ApiKey', 'Api-Key', 'Api-Token']) {
    for (const [word, token, hidden] of [
      [scheme, short, entry.short],
      [scheme, 'inventory-00000', entry.short],
      [scheme, long, entry.long],
      [scheme.toLowerCase(), long, entry.short],
    ] as const) {
      await t.test(`${entry.name}: ${word} ${token}`, async (row) => {
        const { workspace, options } = await configured(row, source, entry.entry(`${word} ${token}`));
        assert.equal(await published(`Check ${token} today.\n`, workspace, options), `Check ${hidden ? '[REDACTED]' : token} today.\n`);
      });
    }
  }
});

for (const source of sources) test(`a ${source} MCP entry leaves genuine scheme defaults and scheme-plus-reference text visible`, async (t) => {
  for (const name of ['Authorization', 'Proxy-Authorization', 'X-Auth-Mode', 'X-Note', 'API_AUTH', 'LABEL']) {
    const entry = (value: string) => /^[A-Z_]+$/u.test(name) ? env(name, value) : header(name, value);
    await t.test(`${name} with a genuine scheme default`, async (row) => {
      const { workspace, options } = await configured(row, source, entry('prefix ${' + unset + ':-Negotiate}'));
      const text = 'Please use Negotiate here.\n';
      assert.equal(await published(text, workspace, options), text);
    });
    for (const space of [' ', '\t']) {
      const templated = ['Negotiate', u, v].join(space);
      await t.test(`${name} with only references after the scheme (${JSON.stringify(space)})`, async (row) => {
        const { workspace, options } = await configured(row, source, entry(templated));
        assert.equal(await published(templated, workspace, options), templated);
      });
    }
  }
});

for (const source of sources) if (source !== 'inline') {
  test(`a ${source} MCP header computes the scheme split after JSON decoding`, async (t) => {
    for (const name of ['Authorization', 'Proxy-Authorization', 'X-Auth-Mode']) {
      await t.test(name, async (row) => {
        const { workspace, options } = await configured(row, source, header(name, 'Signature keyId=xx'),
          (value) => JSON.stringify(value).replace('Signature keyId=xx', 'Signature keyId=x\\u0078'));
        assert.equal(await published('Show Signature ke', workspace, options), 'Show Signature ke');
        assert.equal(await published('Show Signature keyI', workspace, options), 'Show [REDACTED]');
      });
    }
  });

  test(`a ${source} MCP entry protects the written spelling of a learned token and leaves a public scheme word visible`, async (t) => {
    const token = 'fixture/serialized-0000';
    const written = 'fixture\\u002fserialized-0000';
    const entries = [
      ['Authorization', (value: string) => header('Authorization', value), 'Signature'],
      ['Proxy-Authorization', (value: string) => header('Proxy-Authorization', value), 'Signature'],
      ['X-Auth-Mode', (value: string) => header('X-Auth-Mode', value), 'Signature'],
      ['X-Note', (value: string) => header('X-Note', value), 'Token'],
      ['API_AUTH', (value: string) => env('API_AUTH', value), 'Signature'],
      ['LABEL', (value: string) => env('LABEL', value), 'Token'],
    ] as const;
    for (const [name, entry, scheme] of entries) {
      await t.test(name + ' token', async (row) => {
        const { workspace, options } = await configured(row, source, entry(`${scheme} ${token}`),
          (config) => JSON.stringify(config).replace(token, written));
        assert.equal(await published(`Use ${token}, then ${written} here.\n`, workspace, options), 'Use [REDACTED], then [REDACTED] here.\n');
      });
      await t.test(name + ' public word', async (row) => {
        const publicWord = 'N\\u0065gotiate';
        const { workspace, options } = await configured(row, source, entry('Negotiate'),
          (config) => JSON.stringify(config).replace('Negotiate', publicWord));
        const text = `Use Negotiate or ${publicWord} here.\n`;
        assert.equal(await published(text, workspace, options), text);
      });
    }
  });

  if (source === 'plugin' || source === 'marketplace') {
    test(`a ${source} inline manifest definition protects its written JSON credential`, async (t) => {
      const token = 'fixture/manifest-secret-0000';
      const spelling = 'fixture\\/manifest-secret-0000';
      const { workspace, options } = await configured(t, source, header('Authorization', 'Bearer ' + token),
        (config) => JSON.stringify(config).replace(token, spelling), true);
      assert.equal(await published(`Use ${spelling} here.\n`, workspace, options), 'Use [REDACTED] here.\n');
    });
  }
  test(`a ${source} MCP entry maps the scheme range into its written JSON spelling`, async (t) => {
    const decoded = 'Signature ab/cd';
    const written = 'Signa\\u0074ure ab\\u002fcd';
    const { workspace, options } = await configured(t, source, header('Authorization', decoded),
      (config) => JSON.stringify(config).replace(decoded, written));
    // The raw prefix has more than half the whole value but covers none of the token.
    const beforeToken = 'Use Signa\\u0074ure ';
    assert.equal(await published(beforeToken, workspace, options), beforeToken);
    assert.equal(await published('Use Signa\\u0074ure ab\\u002f', workspace, options), 'Use [REDACTED]');
  });
  test(`a ${source} MCP header protects the written spelling of a default substituted into a scheme token`, async (t) => {
    const token = 'fixture/default-token-0000';
    const spelling = 'fixture\\u002fdefault-token-0000';
    const { workspace, options } = await configured(t, source, header('X-Note', 'Bearer ${' + unset + ':-' + token + '}'),
      (config) => JSON.stringify(config).replace(token, spelling));
    assert.equal(await published(`Use ${spelling} here.\n`, workspace, options), 'Use [REDACTED] here.\n');
  });
  test(`a ${source} MCP header protects the written spelling of a substituted credential-variable default under an ordinary name`, async (t) => {
    const decoded = 'fixture/ordinary-0000';
    const written = String.raw`fixture\u002fordinary-0000`;
    const { workspace, options } = await configured(t, source, header('X-Note', '${MS010_REFERENCE_UNSET_TOKEN:-' + decoded + '}'),
      (config) => JSON.stringify(config).replace(decoded, written));
    assert.equal(await published(`Read ${decoded} and ${written} here.\n`, workspace, options), 'Read [REDACTED] and [REDACTED] here.\n');
  });
}

for (const source of sources) test(`an entry in a ${source} MCP server is judged by its literal text and its name`, async (t) => {
  for (const entry of entries) await t.test(entry.name, async (row) => {
    const { workspace, options } = await configured(row, source, entry.server);
    const hidden = typeof entry.hidden === 'boolean' ? entry.hidden : entry.hidden(source);
    assert.equal(await published(`entry ${entry.printed} end\n`, workspace, options), `entry ${hidden ? '[REDACTED]' : entry.printed} end\n`);
  });
});
