import '../support/requireHomeGuard.js';
import test from 'node:test';

import { names, lengths, fake, whitespace, nearWhitespace, routes, variants, verify } from '../support/credentialSchemeCases.js';
import { registerSchemeRemainder } from '../support/credentialSchemeRemainder.js';

const ORACLE_TIMEOUT_MS = 600_000;

for (const route of routes.slice(2)) {
  test(`all scheme names and lookalikes through ${route.name} spellings`, { timeout: ORACLE_TIMEOUT_MS }, async (t) => {
    let probes = 0;
    let rows = 0;
    for (const name of names) for (const word of variants(name)) for (const length of lengths) {
      probes += await verify(t, 'words', route, { word, token: fake.slice(0, length), padding: '', separator: ' ' });
      rows++;
    }
    t.diagnostic(`${rows} generated source values and ${probes} assistant publications`);
  });
}

for (const [routeIndex, route] of routes.entries()) {
  test(`every whitespace and line terminator through ${route.name} fields`, { timeout: ORACLE_TIMEOUT_MS }, async (t) => {
    let probes = 0;
    let rows = 0;
    for (const [index, code] of [...whitespace, ...nearWhitespace].entries()) {
      const character = String.fromCodePoint(code);
      for (const [lengthIndex, length] of lengths.entries()) {
        const name = names[(index + routeIndex * lengths.length + lengthIndex) % names.length]!;
        const words = variants(name);
        const token = fake.slice(0, length);
        for (const word of [words[0]!, words.find((variant) => !variant.genuine && [...variant.text].some((letter) => letter.charCodeAt(0) > 0x7f))!]) {
          for (const shape of [{ word, token, padding: character, separator: ' ' }, { word, token, padding: '', separator: character }]) {
            probes += await verify(t, 'whitespace', route, shape);
            rows++;
          }
        }
      }
    }
    t.diagnostic(`${rows} generated source values and ${probes} assistant publications`);
  });
}

registerSchemeRemainder();
