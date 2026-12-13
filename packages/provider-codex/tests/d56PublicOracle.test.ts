import assert from 'node:assert/strict';
import test from 'node:test';
import { codexRecord, type CodexJsonObject } from '../src/node/protocol.js';
import { cutScript, EXIT_KINDS, playCut, type CutScript } from './support/cutPointPlay.js';
import { d56Reference } from './support/d56Reference.js';
import { carriedText, withPlantingInstance, withRawPlantingInstance } from './support/displayPlanting.js';
import { messageTurn, piece, scriptedTurn } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';

const ID = 'd56-oracle-item';
const SETS = [
  ['abcdefghijklmnopqrstuvwxyz012345'],
  ['zz-hunter2-abcdefghijk', 'hunter2'],
  ['abcdefghijk', 'abcde!', 'hunter2'],
  ['Bearer 0123456789ABCDEF', '0123456789ABCDEF'],
] as const;
const SCHEME_TOKENS: ReadonlyMap<string, string> = new Map([SETS[3]]);
const MODES = ['none', 'extend', 'inside', 'diverge', 'complete', 'separate_complete'] as const;
type Family = 'reasoning' | 'patch' | 'command';
type Mode = typeof MODES[number];
type Text = { value: number; text: string; field?: number };

test('bounded stream evidence stops at a whole replacement without appending later text', async () => {
  const key = 'test-value-for-evidence-bound';
  const before = 'x'.repeat(7_996);
  for (const [value, evidence] of [[key, before], ['[REDACTED]', before + '[RED']] as const) {
    const turn = messageTurn([before + value, ' afterward']);
    await withPlantingInstance({ extraSecretValues: [key], harnessLogin: true, turnsByPrompt: { bounded: turn } }, async (codex) => {
    const run = await playTurn(codex, 'bounded');
    assert.equal(run.failure, undefined);
    const deltas = run.events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
    assert.equal(deltas, before + '[REDACTED] afterward');
    const completed = run.published.map(codexRecord).find((output) => codexRecord(output.event).type === 'item.completed');
      assert.equal(codexRecord(codexRecord(codexRecord(completed?.evidence).data).item).text, evidence);
    });
  }
});

function scenario(family: Family, key: string, count: number, mode: Mode) {
  const prefix = key.slice(0, -3);
  const endings = { none: '', extend: ' ordinary', inside: key.slice(-3, -1), diverge: ' different',
    complete: key.slice(-3), separate_complete: key.slice(-3) + ' retained' };
  const shapes = Array.from({ length: count }, (_, index) => prefix.slice(
    Math.floor(index * prefix.length / count), Math.floor((index + 1) * prefix.length / count)));
  const change = (diff: string) => ({ path: 'preview.txt', kind: { type: 'add' }, diff });
  const make = (value: string, complete = false): CodexJsonObject => family === 'command' ? {
    id: ID, type: 'commandExecution', command: 'printf oracle', cwd: '/workspace', aggregatedOutput: value,
    ...(complete ? { status: 'completed', exitCode: 0 } : { status: 'inProgress' }),
  } : family === 'reasoning' ? {
    id: ID, type: 'reasoning', summary: value ? [...shapes.slice(0, -1), value] : [], content: [],
  } : { id: ID, type: 'fileChange', changes: value ? [change(value)] : [], status: complete ? 'completed' : 'inProgress' };

  const pieces: Text[] = shapes.map((text, value) => ({ text, value: family === 'command' ? 0 : value }));
  const messages = [
    piece('item/started', { item: make('') }),
    ...pieces.map(({ text, value }) => family === 'command'
      ? piece('item/commandExecution/outputDelta', { itemId: ID, delta: text })
      : family === 'reasoning' ? piece('item/reasoning/summaryTextDelta', { itemId: ID, summaryIndex: value, delta: text })
      : piece('item/fileChange/patchUpdated', { itemId: ID, changes: [change(text)] })),
  ];
  if (mode === 'none') return { turn: scriptedTurn(messages, false), pieces, final: undefined };
  const last = family === 'command' ? prefix : shapes.at(-1)!;
  const appended = endings[mode];
  const divergent = mode === 'diverge' || mode === 'separate_complete';
  const finalValue = divergent ? count : pieces.at(-1)!.value;
  const copy = divergent ? appended : last + appended;
  messages.push(piece('item/completed', { item: make(copy, true) }));
  const final = divergent && family !== 'patch' ? finalValue : undefined;
  pieces.push({ value: finalValue, text: appended, ...(final === undefined ? {} : { field: 1 }) });
  return { turn: scriptedTurn(messages, false), pieces, final };
}

function project(pieces: readonly Text[], values: readonly string[], final: number | undefined) {
  const expected = d56Reference(pieces, values, SCHEME_TOKENS);
  if (final === undefined) return { deltas: expected.stream, final: [] as string[] };
  return { deltas: expected.fields.get(0) ?? '', final: [expected.fields.get(1) ?? ''] };
}

for (const family of ['reasoning', 'patch', 'command'] as const) {
  test(`D56 public ${family} copies and evidence agree with the oracle at all five exits`, async () => {
    let count = 0;
    for (const values of SETS) for (const enabled of [false, true]) {
      let script: CutScript | undefined;
      await withRawPlantingInstance({ withoutCredentials: !enabled, extraSecretValues: values, harnessLogin: true, policy: true,
        react: (message, codex) => script?.react(message, codex) }, async (codex) => {
        for (const nativeCount of [1, 2, 3]) for (const mode of MODES) {
          const { turn, pieces, final } = scenario(family, values[0], nativeCount, mode);
          for (let cut = 1; cut <= turn.beforeApproval.length; cut++) for (const exit of EXIT_KINDS) {
            const context = JSON.stringify({ family, nativeCount, mode, cut, exit, enabled, key: values[0] });
            const callbackStart = codex.callbacks.length;
            const stderrStart = codex.stderr.length;
            script = cutScript(turn, cut, exit);
            const run = await playCut(codex, script, turn, cut, exit, ++count);
            const text = run.outputs.flatMap((output) =>
              output.kind === 'event' && output.event.type === 'content.delta' ? [output.event.payload.delta] : []).join('');
            const seen = run.outputs.flatMap((output) => output.kind === 'event'
              && output.event.type === 'item.completed' ? output.event.payload.finalContent?.map(({ text }) => text) ?? [] : []);
            const received = pieces.slice(0, Math.max(0, cut - 2));
            const finalOwner = received.length === pieces.length ? final : undefined;
            const secretValues = enabled ? values : [];
            const expected = project(received, secretValues, finalOwner);
            if (exit === 'cancel') {
              // The stdout fence proves delivery to the provider. The caller can leave before any queued output is published.
              assert.equal((run.error as Error | undefined)?.name, 'AbortError', context);
              assert.ok(expected.deltas.startsWith(text), context);
              assert.deepEqual(seen, expected.final.slice(0, seen.length), context);
            } else {
              assert.deepEqual([text, seen], [expected.deltas, expected.final], context);
            }
            const fields = carriedText([run.outputs, codex.callbacks.slice(callbackStart), codex.stderr.slice(stderrStart)]);
            for (const value of secretValues) assert.ok(!fields.includes(value), context);
            for (const output of run.outputs) {
              if (output.kind !== 'event' || output.event.type !== 'item.completed' || output.evidence === undefined
                || output.evidence.source !== 'item/completed') continue;
              const item = codexRecord(codexRecord(output.evidence.data).item);
              if (finalOwner !== undefined) {
                if (family === 'reasoning') assert.equal(item.summary, undefined, context);
                if (family === 'command') assert.equal(item.aggregatedOutput, undefined, context);
                continue;
              }
              if (family === 'reasoning' && Array.isArray(item.summary)) assert.equal(item.summary.join(''), text, context);
              if (family === 'command' && typeof item.aggregatedOutput === 'string') assert.equal(item.aggregatedOutput, text, context);
            }
          }
        }
      });
    }
    assert.equal(count, 4 * 2 * 5 * (3 + 4 + 5 + 5 * (4 + 5 + 6)));
  });
}

test('tool and hook progress evidence repeats the settled public message', async () => {
  const key = SETS[0][0];
  const texts = [key, key.slice(0, -1), `${key.slice(0, -1)}!`];
  const messages = texts.flatMap((text, index) => [
    piece('item/mcpToolCall/progress', { itemId: `mcp-${index}`, message: text }),
    piece('hook/started', { run: { id: `hook-${index}`, eventName: 'preToolUse', statusMessage: text } }),
  ]);
  let cases = 0;
  for (const enabled of [false, true]) {
    await withPlantingInstance({ withoutCredentials: true, ...(enabled ? { env: { CODEX_API_KEY: key } } : {}), policy: true,
      turnsByPrompt: { progress: scriptedTurn(messages) },
    }, async (codex) => {
      const run = await playTurn(codex, 'progress');
      assert.equal(run.failure, undefined);
      const published = run.published.filter((value) => (value as { event?: { type?: string } })?.event?.type === 'progress.updated');
      assert.equal(published.length, 6);
      for (const [index, value] of published.entries()) {
        const output = value as { event: { payload: { message: string } }; evidence: { data: CodexJsonObject } };
        const expected = d56Reference([{ value: 0, text: texts[Math.floor(index / 2)]! }], enabled ? [key] : []).stream;
        const evidence = index % 2 === 0 ? output.evidence.data.message : codexRecord(output.evidence.data.run).statusMessage;
        assert.equal(output.event.payload.message, expected);
        assert.equal(evidence, expected);
        cases++;
      }
    });
  }
  assert.equal(cases, 12);
});

test('closed native values follow D56 at every split in summaries, evidence and display callbacks', async () => {
  let cases = 0;
  for (const [key, ...nested] of SETS) {
    const values = [key, ...nested];
    const inputs = Array.from({ length: key.length }, (_, index) => index + 1).flatMap((length) => [
      key.slice(0, length), `${key.slice(0, length)} ordinary`,
    ]);
    const messages = inputs.flatMap((input, index) => [
      piece('item/started', { item: { id: `command-${index}`, type: 'commandExecution', status: 'inProgress', command: `curl -H ${input}` } }),
      piece('item/started', { item: { id: `query-${index}`, type: 'webSearch', query: `find ${input}` } }),
    ]);
    for (const enabled of [true, false]) {
      await withPlantingInstance({ withoutCredentials: !enabled, extraSecretValues: values, harnessLogin: true, policy: true,
        turnsByPrompt: { closed: scriptedTurn(messages) },
      }, async (codex) => {
        const run = await playTurn(codex, 'closed');
        assert.equal(run.failure, undefined);
        const found = run.published.flatMap((output) => {
          const value = codexRecord(output);
          return codexRecord(value.event).type === 'item.started' && codexRecord(value.evidence).source === 'item/started' ? [value] : [];
        });
        assert.equal(found.length, inputs.length * 2);
        for (const [index, itemOutput] of found.entries()) {
          const command = index % 2 === 0;
          const native = `${command ? 'curl -H' : 'find'} ${inputs[Math.floor(index / 2)]!}`;
          const expected = d56Reference([{ value: 0, text: native }], enabled ? values : [], SCHEME_TOKENS).stream;
          const details = codexRecord(codexRecord(codexRecord(itemOutput.event).payload).details);
          const evidence = codexRecord(codexRecord(codexRecord(itemOutput.evidence).data).item);
          assert.equal(details[command ? 'commandSummary' : 'querySummary'], expected.trim());
          assert.equal(evidence[command ? 'command' : 'query'], expected);
          if (expected !== native) {
            assert.equal(carriedText(itemOutput).includes(native), false);
            assert.equal(codex.callbacks.includes(native), false);
          }
          cases++;
        }
      });
    }
  }
  assert.equal(cases, 8 * (32 + 22 + 11 + 23));
});

test('a published chunk whose native and public views diverged keeps its literal prefix', async () => {
  const key = SETS[0][0];
  const prefix = key.slice(0, -1);
  const literal = `curl -H ${prefix}`;
  const turn = scriptedTurn([
    piece('item/started', { item: { id: ID, type: 'reasoning', summary: [], content: [] } }),
    piece('item/reasoning/summaryTextDelta', { itemId: ID, summaryIndex: 0, delta: literal }),
    piece('item/reasoning/summaryTextDelta', { itemId: ID, summaryIndex: 1, delta: ' other ' }),
    piece('item/reasoning/summaryTextDelta', { itemId: ID, summaryIndex: 0, delta: '! continued' }),
    piece('item/completed', { item: { id: ID, type: 'reasoning', summary: [literal + '! continued', ' other '], content: [] } }),
    piece('item/started', { item: { id: 'command', type: 'commandExecution', status: 'inProgress', command: literal } }),
  ]);
  await withPlantingInstance({ harnessLogin: true, extraSecretValues: [key], policy: true, turnsByPrompt: { projection: turn } }, async (codex) => {
    const run = await playTurn(codex, 'projection');
    assert.equal(run.failure, undefined);
    const emitted = run.published.map(codexRecord);
    const deltas = emitted.flatMap(({ event }) => codexRecord(event).type === 'content.delta' ? [codexRecord(codexRecord(event).payload).delta] : []);
    assert.equal(deltas.join(''), `${literal} other ! continued`);
    assert.ok(deltas.some((delta) => typeof delta === 'string' && delta.endsWith(prefix)));
    const started = emitted.find(({ evidence }) => codexRecord(codexRecord(codexRecord(evidence).data).item).id === 'command');
    assert.ok(started);
    assert.equal(codexRecord(codexRecord(codexRecord(started.event).payload).details).commandSummary, 'curl -H [REDACTED]');
  });
});
