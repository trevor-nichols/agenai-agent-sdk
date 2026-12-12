import './support/requireHomeGuard.js';
import test from 'node:test';

import { fake, lengths, names, nearWhitespace, routes, variants, verify, whitespace } from './support/credentialSchemeCases.js';

const words = [
  [variants('Bearer')[0]!, 16],
  [variants('Api-Token')[0]!, 15],
  [variants('Api-Token')[0]!, 16],
  [variants('Bearer').find((word) => word.text.includes('Ｂ'))!, 16],
  [variants('Bearer').find((word) => word.text.includes('а'))!, 16],
  [variants('PrivateToken').find((word) => word.text.includes('K'))!, 16],
  [variants('Signature').find((word) => word.text.includes('ſ'))!, 16],
] as const;

for (const [routeIndex, route] of routes.entries()) {
  test(`representative scheme words through ${route.name} fields`, async (t) => {
    for (const [word, length] of words) {
      await verify(t, 'words', route, { word, token: fake.slice(0, length), padding: '', separator: ' ' });
    }
  });
  test(`representative whitespace classes through ${route.name} fields`, async (t) => {
    const codes = [...whitespace, ...nearWhitespace];
    for (const code of [0x09, 0x20, 0x85, 0xa0, 0x2000, 0x2028, 0x2029, 0x180e, 0x200b, 0xfeff]) {
      const index = codes.indexOf(code);
      const lengthIndex = lengths.length - 1;
      const name = names[(index + routeIndex * lengths.length + lengthIndex) % names.length]!;
      const word = variants(name)[0]!;
      const character = String.fromCodePoint(code);
      await verify(t, 'whitespace', route, { word, token: fake, padding: character, separator: ' ' });
      await verify(t, 'whitespace', route, { word, token: fake, padding: '', separator: character });
    }
  });
}
