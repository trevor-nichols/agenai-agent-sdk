import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexStreamCredentials, projectCodexParts } from '../src/node/streamCredentials.js';
import { d56Reference } from './support/d56Reference.js';

const schemeValue = 'Bearer 0123456789ABCDEF';
const schemeToken = '0123456789ABCDEF';
const DATA = [
  { name: 'single', key: 'abcdefghijklmnopqrstuvwxyz012345', values: ['abcdefghijklmnopqrstuvwxyz012345'] },
  { name: 'nested', key: 'zz-hunter2-and-long', values: ['zz-hunter2-and-long', 'hunter2'] },
  { name: 'short', key: 'hunting', values: ['hunter2'] },
  { name: 'opaque scheme-shaped value', key: schemeValue, values: [schemeValue] },
  { name: 'scheme', key: schemeValue, values: Object.assign([schemeValue, schemeToken], {
    measuredSpans: new Map([[schemeValue, [{ start: 7, end: schemeValue.length }]]]),
  }) },
] as const;

test('final part projection agrees with the oracle at each nested short value split and raw cutoff', () => {
  let cases = 0;
  for (const size of [8, 9]) {
    const short = 'QWERTYUIO'.slice(0, size);
    const key = `abc${short}0123456789abcdef`;
    const values = [key, short];
    for (const text of [key, key.slice(0, -1) + 'Z', short + ' ordinary', ' ordinary']) {
      const source = `pad ${text} end`;
      for (let cut = 1; cut <= source.length; cut++) {
        const retained = source.slice(0, cut);
        for (const parts of [[retained], ...splits(retained)]) {
          const expected = d56Reference(parts.map((text, value) => ({ value, text })), values);
          assert.deepEqual(projectCodexParts(parts, values).map(({ text }) => text), expected.parts);
          cases++;
        }
      }
    }
  }
  assert.equal(cases, 37_204);
});

function* splits(text: string) {
  for (let first = 1; first < text.length; first++) {
    yield [text.slice(0, first), text.slice(first)];
    for (let second = first + 1; second < text.length; second++) {
      yield [text.slice(0, first), text.slice(first, second), text.slice(second)];
    }
  }
}

for (const { name, key, values } of DATA) {
  const tokens = name === 'scheme' ? new Map([[schemeValue, schemeToken]]) : undefined;
  test(`D56 union matches the offline oracle at every ${name} split and cut`, () => {
    let count = 0;
    for (const ending of ['', key.at(-1)!, `${key.at(-1)!} done`, '!', ` ${key}`]) {
      const stem = key.slice(0, -1);
      for (const parts of [[stem], ...splits(stem)]) for (const family of ['reasoning', 'patch', 'command'] as const) {
        const native = parts.map((text, index) => ({ text, value: family === 'command' ? 0 : index }));
        const diverges = ending.startsWith(' ');
        if (ending) native.push({ text: ending, value: diverges || family === 'patch' ? parts.length : native.at(-1)!.value });
        for (let cut = 0; cut <= native.length; cut++) {
          const received = native.slice(0, cut);
          const guard = createCodexStreamCredentials<number>(() => values);
          let published = '';
          for (const [index, piece] of received.entries()) {
            const prior = received[index - 1];
            if (prior && prior.value !== piece.value && family !== 'reasoning') guard.finish(prior.value);
            guard.append(piece.value, piece.text);
            published += guard.drain().map(({ text }) => text).join('');
          }
          guard.settle();
          published += guard.drain().map(({ text }) => text).join('');
          assert.equal(published, d56Reference(received, values, tokens).stream, JSON.stringify({ family, received }));
          count++;
        }
      }
    }
    const size = key.length - 1;
    const triples = (size - 1) * (size - 2) / 2;
    assert.equal(count, 3 * (2 + 3 * (size - 1) + 4 * triples + 4 * (3 + 4 * (size - 1) + 5 * triples)));
  });

  test(`separate final fields settle independently at every ${name} split and cut`, () => {
    const stem = key.slice(0, -1);
    let cases = 0;
    for (const parts of [[stem], ...splits(stem)]) {
      const last = parts.length;
      for (const final of [' divergent', key.at(-1)!, `${key.at(-1)!} done`, ` ${key}`]) {
        const pieces = [...parts.map((text, value) => ({ text, value })), { text: final, value: last, field: 1 }];
        for (let cut = 0; cut <= pieces.length; cut++) {
          const guard = createCodexStreamCredentials<number>(() => values);
          const received = pieces.slice(0, cut);
          for (const { value, text } of received) if (value !== last) guard.append(value, text);
          guard.settle();
          const live = guard.drain().map(({ text }) => text).join('');
          const finalParts = received.filter(({ value }) => value === last).map(({ text }) => text);
          const ended = projectCodexParts(finalParts, values).map(({ text }) => text).join('');
          const expected = d56Reference(received, values, tokens).fields;
          assert.deepEqual([live, ended],
            [expected.get(0) ?? '', expected.get(1) ?? ''], JSON.stringify(received));
          cases++;
        }
      }
    }
    const splitPoints = stem.length - 1;
    assert.equal(cases, 4 * (3 + 4 * splitPoints + 5 * splitPoints * (splitPoints - 1) / 2));
  });
}

test('an overlapping replacement retains public matches across a third native value', () => {
  const parts = [{ value: 0, text: 'abcde' }, { value: 1, text: 'fgh' }, { value: 2, text: 'ijk' }];
  const values = ['abcdefghijk', 'abcde!'];
  const stream = createCodexStreamCredentials<number>(() => values);
  for (const part of parts) {
    stream.append(part.value, part.text);
    stream.finish(part.value);
    assert.deepEqual(stream.drain(), part.value < 2 ? [] : [{ owner: 0, text: '[REDACTED]', replacements: [{ start: 0, end: 10 }] }]);
  }
  stream.settle();
  assert.deepEqual(stream.drain(), []);
  assert.equal(d56Reference(parts, values).stream, '[REDACTED]');
});

test('a short candidate that diverged inside a longer hold remains literal', () => {
  const values = ['abchunting-followed-by-a-much-longer-token', 'hunter2'];
  for (let split = 0; split <= 'abchunting'.length; split++) {
    const text = 'abchunting';
    const stream = createCodexStreamCredentials<number>(() => values);
    stream.append(0, text.slice(0, split));
    stream.append(0, text.slice(split));
    stream.settle();
    assert.equal(stream.drain().map(({ text }) => text).join(''), text);
  }
});
