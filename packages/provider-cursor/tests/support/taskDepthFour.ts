import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { exits, isExit, observationsAt, type Exit, type Source, type Symbol } from './taskModel.js';
import { taskReplay } from './taskReplay.js';

export function testDepthFourTaskTraces(t: TestContext, small: boolean) {
  const { assertTrace } = taskReplay(t);
  return visitDepthFourTaskTraces(t, small, assertTrace);
}

export async function visitDepthFourTaskTraces(
  t: Pick<TestContext, 'diagnostic'>,
  small: boolean,
  assertTrace: ReturnType<typeof taskReplay>['assertTrace'],
) {
  const observations = observationsAt(small);
  const alphabet: Symbol[] = [...observations, ...exits];
  const symbolsSeen = new Set<Symbol>();
  const pairsSeen = new Set<string>();
  const admittedPairs = new Set<string>();
  const tested = new Set<string>();
  let generated = 0;
  async function visit(word: Symbol[]) {
    generated++;
    for (const [index, symbol] of word.entries()) {
      symbolsSeen.add(symbol);
      if (index > 0) pairsSeen.add(JSON.stringify([word[index - 1], symbol]));
    }
    const cut = word.findIndex(isExit);
    const exit = (cut < 0 ? 'end' : word[cut]) as Exit;
    const admitted = (cut < 0 ? word : word.slice(0, cut)) as Source[];
    for (const [index, symbol] of admitted.entries()) {
      if (index > 0) admittedPairs.add(JSON.stringify([admitted[index - 1], symbol]));
    }
    const key = JSON.stringify([admitted, exit]);
    if (!tested.has(key)) {
      tested.add(key);
      await assertTrace(admitted, exit, small, key);
    }
    if (word.length === 4) return;
    for (const symbol of alphabet) await visit([...word, symbol]);
  }
  await visit([]);
  assert.equal(generated, 1 + alphabet.length + alphabet.length ** 2 + alphabet.length ** 3 + alphabet.length ** 4);
  assert.equal(tested.size, observations.length ** 4 + exits.length *
    (1 + observations.length + observations.length ** 2 + observations.length ** 3));
  assert.equal(symbolsSeen.size, alphabet.length);
  assert.equal(pairsSeen.size, alphabet.length ** 2);
  assert.equal(admittedPairs.size, observations.length ** 2);
  t.diagnostic(`${generated} generated words, ${tested.size} executed traces, ${pairsSeen.size} ordered pairs at ${small ? '8 items' : 'the default bound'}`);
}
