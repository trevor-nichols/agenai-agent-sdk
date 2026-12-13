import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createCodexCredentialSet } from '../src/node/credentials.js';
import { codexQuotedText } from '../src/node/credentialSpellings.js';
import { codexStoredValue } from '../src/node/credentialValues.js';
import { projectCodexParts, projectCodexValue } from '../src/node/streamCredentials.js';
import { fake, forms, lengths, names, nearWhitespace, probes, type Route, routes, type Shape, variants, whitespace } from './support/credentialSchemeCases.js';

function verifyClassification(route: Route, shape: Shape): void {
  const { raw, samples, spellings } = forms(route, shape);
  const written = route.writer(raw);
  const set = createCodexCredentialSet(route.key === 'application' ? { extraSecretValues: [raw] }
    : route.key === 'nativeVariable' ? { env: { OPENAI_API_KEY: raw } }
    : route.key === 'proxyPassword' ? { env: { HTTPS_PROXY: `http://fixture:${written}@127.0.0.1:9` } } : {});
  if (route.key === 'authStore') set.learnStored([codexStoredValue(codexQuotedText('authStore', raw, [written]))]);
  if (route.key === 'mcpLiteral') set.learnRedacted([{ key: 'mcpLiteral', name: 'X-Fixture-Token', value: raw, raw: [written] }]);
  for (const { chunks, expected } of probes(samples, spellings)) {
    const input = chunks.join('');
    const projected = input.startsWith('Memo=') ? projectCodexValue(input, set.values()) : projectCodexParts([input], set.values())[0]!;
    assert.equal(projected.text, expected, `${route.name} ${JSON.stringify(raw)} in ${JSON.stringify(chunks)}`);
  }
}

for (const route of routes.slice(2)) {
  test(`classify every scheme word and lookalike in ${route.name} text`, () => {
    for (const name of names) for (const word of variants(name)) for (const length of lengths) {
      verifyClassification(route, { word, token: fake.slice(0, length), padding: '', separator: ' ' });
    }
  });
}

for (const [routeIndex, route] of routes.entries()) {
  test(`classify every whitespace and lookalike separator in ${route.name} text`, () => {
    for (const [index, code] of [...whitespace, ...nearWhitespace].entries()) {
      const character = String.fromCodePoint(code);
      for (const [lengthIndex, length] of lengths.entries()) {
        const name = names[(index + routeIndex * lengths.length + lengthIndex) % names.length]!;
        const words = variants(name);
        const token = fake.slice(0, length);
        for (const word of [words[0]!, words.find((variant) => !variant.genuine && /[^\x00-\x7f]/u.test(variant.text))!]) {
          verifyClassification(route, { word, token, padding: character, separator: ' ' });
          verifyClassification(route, { word, token, padding: '', separator: character });
        }
      }
    }
  });
}
