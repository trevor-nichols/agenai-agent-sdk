import assert from 'node:assert/strict';
import test from 'node:test';

import { codexRecord, type CodexJsonObject } from '../src/node/protocol.js';
import { carriedText, withPlantingInstance } from './support/displayPlanting.js';
import { playTurn } from './support/plantedTurns.js';
import { AT, piece, scriptedTurn } from './support/displayScriptedTurns.js';

import { ITEM, reasoning, summaryDelta, patch, native, type ShapeCase, checkShapes } from './support/credentialSourceShapeFixtures.js';

const INNER = 'test-value-0000-inner';
const NESTED_ENV = { CODEX_CONNECTORS_TOKEN: `zz-${INNER}-abcdef-0123456789-long-extra-tail`, CODEX_API_KEY: INNER };

for (const shape of ['reasoning parts', 'sorted patch paths', 'terminal cut'] as const) {
  test(`nested credential settlement scans the ${shape} at each split`, async () => {
    const turns: Record<string, ReturnType<typeof scriptedTurn>> = {};
    const cases: ShapeCase[] = [];
    for (let cut = 1; cut <= INNER.length; cut++) {
      for (const value of [INNER, 'o'.repeat(INNER.length)]) {
        const prompt = `${value === INNER ? 'credential' : 'ordinary'}-${cut}`;
        const part = value.slice(0, cut);
        const rest = value.slice(cut);
        const readme = piece('item/fileChange/patchUpdated', { itemId: ITEM, changes: [
          { path: 'README.md', kind: { type: 'add' }, diff: '# Readme\n' },
        ] });
        const [frames, pieces] = shape === 'terminal cut' ? [
          [piece('item/started', { item: reasoning() }), summaryDelta(0, `log zz-${part}`),
            piece('item/completed', { item: reasoning([`log zz-${part}`]) })],
          [native(0, `log zz-${part}`)],
        ] as const : shape === 'reasoning parts' ? [
          [piece('item/started', { item: reasoning() }), summaryDelta(0, `log zz-${part}`), summaryDelta(1, 'B. '),
            ...(rest ? [summaryDelta(0, rest)] : []), piece('item/completed', { item: reasoning([`log zz-${value}`, 'B. ']) })],
          [native(0, `log zz-${part}`), native(1, 'B. '), native(0, rest)],
        ] as const : [
          [patch(`TOKEN=zz-${part}`), readme, patch(`TOKEN=zz-${value}`, true)],
          [native(0, `TOKEN=zz-${part}`), native(1, '# Readme\n'), native(0, rest)],
        ] as const;
        turns[prompt] = scriptedTurn(frames);
        cases.push({ prompt, pieces });
      }
    }
    assert.equal(cases.length, 2 * INNER.length);
    await checkShapes(cases, turns, NESTED_ENV);
  });
}

for (const shape of ['reasoning parts', 'patch values'] as const) {
  test(`public-stream half threshold protects every split across ${shape}`, async () => {
    const key = 'Z1ABCDEFGHIJKLMNOPQRSTabcdefghijklmnopqrst';
    assert.equal(key.length, 42);
    const turns: Record<string, ReturnType<typeof scriptedTurn>> = {};
    const cases: ShapeCase[] = [];
    for (const length of [20, 21, 41]) {
      for (let cut = 1; cut < length; cut++) {
        for (const value of [key, 'o'.repeat(key.length)]) {
          const prompt = `${value === key ? 'credential' : 'ordinary'}-${length}-${cut}`;
          const prefix = value.slice(0, cut);
          const continuation = value.slice(cut, length);
          turns[prompt] = shape === 'reasoning parts' ? scriptedTurn([
            piece('item/started', { item: reasoning() }), summaryDelta(0, `log ${prefix}`), summaryDelta(1, `${continuation}!`),
            piece('item/completed', { item: reasoning([`log ${prefix}`, `${continuation}!`]) }),
          ]) : scriptedTurn([piece('item/fileChange/patchUpdated', { itemId: ITEM, changes: [
            { path: 'first', kind: { type: 'add' }, diff: `log ${prefix}` },
            { path: 'second', kind: { type: 'add' }, diff: `${continuation}!` },
          ] })]);
          cases.push({ prompt, pieces: [native(0, `log ${prefix}`), native(1, `${continuation}!`)],
            ...(shape === 'reasoning parts' ? { evidence: 'summary' as const } : {}) });
        }
      }
    }
    assert.equal(cases.length, 158);
    await checkShapes(cases, turns, { CODEX_CONNECTORS_TOKEN: key });
  });
}

test('the public-stream threshold counts the authorization token without its scheme', async () => {
  const token = 'Z1ABCDEFGHIJKLMNOPQRSTabcdefghijklmnopqrst';
  const heading = 'Bearer ';
  const cases: ShapeCase[] = [];
  const turns: Record<string, ReturnType<typeof scriptedTurn>> = {};
  for (const length of [20, 21, 41, 42]) {
    for (let cut = 1; cut < heading.length + length; cut++) {
      for (const value of [token, 'o'.repeat(token.length)]) {
        const material = heading + value.slice(0, length);
        const prefix = material.slice(0, cut);
        const continuation = material.slice(cut);
        const prompt = `${value === token ? 'credential' : 'ordinary'}-authorization-${length}-${cut}`;
        turns[prompt] = scriptedTurn([
          piece('item/started', { item: reasoning() }), summaryDelta(0, prefix), summaryDelta(1, `${continuation}!`),
          piece('item/completed', { item: reasoning([prefix, `${continuation}!`]) }),
        ]);
        cases.push({ prompt, pieces: [native(0, prefix), native(1, `${continuation}!`)], evidence: 'summary' });
      }
    }
  }
  assert.equal(cases.length, 296);
  const schemeValue = heading + token;
  await checkShapes(cases, turns, { CODEX_CONNECTORS_TOKEN: schemeValue }, [schemeValue, token], new Map([[schemeValue, token]]));
});

for (const field of ['summary', 'content'] as const) {
  test(`reasoning snapshot ${field} protects whole credentials across every native part boundary`, async () => {
    const key = 'test-value-0000-ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const turns: Record<string, ReturnType<typeof scriptedTurn>> = {};
    const cases: ShapeCase[] = [];
    for (let cut = 1; cut < key.length; cut++) {
      for (const value of [key, 'z'.repeat(key.length)]) {
        const prompt = `${value === key ? 'credential' : 'ordinary'}-${cut}`;
        const first = `log ${value.slice(0, cut)}`;
        const second = `${value.slice(cut)} done`;
        const delta = field === 'summary' ? summaryDelta : (contentIndex: number, delta: string) =>
          piece('item/reasoning/textDelta', { itemId: ITEM, contentIndex, delta });
        turns[prompt] = scriptedTurn([
          piece('item/started', { item: reasoning() }), delta(0, first), delta(1, second),
          piece('item/completed', { item: { ...reasoning(), [field]: [first, second] } }),
        ]);
        cases.push({ prompt, pieces: [native(0, first), native(1, second)], evidence: field });
      }
    }
    assert.equal(cases.length, 2 * (key.length - 1));
    await checkShapes(cases, turns, { CODEX_API_KEY: key });
  });
}

test('a native turn snapshot guards every item field that mirrors streamed text', async () => {
  const key = 'test-value-0000-turn-snapshot-credential';
  const text = `log ${key.slice(0, -1)}`;
  const parts = ['log ' + key.slice(0, 12), key.slice(12, -1)];
  const items: CodexJsonObject[] = [
    { id: 'reason', type: 'reasoning', summary: parts, content: parts },
    { id: 'message', type: 'agentMessage', text },
    { id: 'plan', type: 'plan', text },
    { id: 'command', type: 'commandExecution', status: 'completed', exitCode: 0, command: 'printf text', aggregatedOutput: text },
    { id: 'file', type: 'fileChange', status: 'completed', changes: [{ path: 'file.txt', kind: { type: 'add' }, diff: text }] },
  ];
  const turn = scriptedTurn([
    ...items.map((item) => piece('item/completed', { item })),
    piece('turn/completed', { turn: { id: AT.turnId, status: 'completed', items } }),
  ], false);
  const play = (guarded: boolean) => withPlantingInstance({ withoutCredentials: true,
    ...(guarded ? { env: { CODEX_CONNECTORS_TOKEN: key } } : {}), turnsByPrompt: { planted: turn },
  }, async (codex) => {
    const run = await playTurn(codex, 'planted');
    assert.equal(run.failure, undefined);
    const outputs = run.published.map((entry) => entry as { event?: { type?: string }; evidence?: { data?: unknown } });
    const evidence = outputs.find((entry) => entry.event?.type === 'turn.completed')?.evidence;
    const observed = codexRecord(codexRecord(evidence?.data).turn).items;
    assert.ok(Array.isArray(observed) && observed.length === 5);
    if (guarded) assert.equal(carriedText([run.published, codex.callbacks, codex.stderr]).includes(key.slice(0, -1)), false);
    return observed.map(codexRecord);
  });
  const [baseline, guarded] = await Promise.all([play(false), play(true)]);
  const textFields = (snapshot: readonly CodexJsonObject[]) => [
    (snapshot[0]?.summary as string[]).join(''), (snapshot[0]?.content as string[]).join(''),
    snapshot[1]?.text, snapshot[2]?.text, snapshot[3]?.aggregatedOutput, snapshot[4]?.changes,
  ];
  assert.deepEqual(textFields(guarded), [...Array<string>(5).fill('log [REDACTED]'), { omitted: true, fileCount: 1 }]);
  assert.deepEqual(textFields(baseline).slice(0, 5), Array<string>(5).fill(text));
});
