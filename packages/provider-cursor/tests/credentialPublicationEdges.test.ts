// ------------------------------------------------------------------------------------------------
//                credentialPublicationEdges.test.ts - Shell and root text: mirrored, cut and final output
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { createScriptedCursorSdk, type CursorFixture } from '../src/testing/index.js';
import { collect, events, fakeKey, sessionInput, turn } from './support.js';
import { routes, withCredentialRoute } from './support/credentialRoutes.js';
import { ordinary, replay } from './support/credentialReplay.js';
import { reference } from './support/d56Oracle.js';
import { compatibility } from './support/recordings.js';
import { start, delta, snapshot, end, content, shortAuthorization, finalKinds, finalText, splitNativeValues } from './support/publicationEdges.js';

const shellCases: { name: string; rows: (value: string, split: number) => CursorFixture['rows']; expected: string }[] = [
  { name: 'stderr-first deltas retain their arrival order before stdout snapshot suffixes', rows: (value, split) => [
    start, delta('stderr', 'B\n'), delta('stdout', 'A\n'), delta('stdout', `e ${value.slice(0, split)}`),
    end(`A\ne ${value} z`, 'B\n'),
  ], expected: 'B\nA\ne [REDACTED] z' },
  ...['running', 'future_running'].map((phase) => ({
    name: `shell deltas advance a ${phase} snapshot before completion`,
    rows: (value: string, split: number) => [start, snapshot(`e ${value.slice(0, split)}`, phase),
      delta('stdout', `${value.slice(split)} z`), end(`e ${value} z`, '')],
    expected: 'e [REDACTED] z',
  })),
  { name: 'alternating shell deltas and snapshots share one position', rows: (value, split) => [
    start, delta('stdout', `e ${value.slice(0, split)}`), snapshot(`e ${value.slice(0, split + Math.floor((value.length - split) / 3))}`),
    delta('stdout', value.slice(split + Math.floor((value.length - split) / 3), split + Math.floor((value.length - split) * 2 / 3))), snapshot(`e ${value} z`), end(`e ${value} z!`, ''),
  ], expected: 'e [REDACTED] z!' },
];
for (const ordered of [false, true]) for (const scenario of shellCases) {
  test(`${scenario.name} (${ordered ? 'ordered' : 'direct'})`, async () => {
    let cases = 0;
    for (let split = 0; split <= fakeKey.length; split++) for (const route of routes) {
      const seen: string[] = [];
      const found = await replay(scenario.rows(fakeKey, split), (value, { field }) => { if (field === 'command_output') seen.push(value); return value; },
        route, compatibility, ordered);
      const control = await replay(scenario.rows(ordinary, split), undefined, route, compatibility, ordered);
      assert.notDeepEqual(found.ingress, control.ingress);
      assert.equal(content(found, 'command_output'), scenario.expected);
      assert.equal(seen.join(''), scenario.expected);
      assert.equal(content(control, 'command_output').replaceAll(ordinary, '[REDACTED]'), scenario.expected);
      assert.deepEqual(found.writes, control.writes);
      cases++;
    }
    const baseline = await replay(scenario.rows(ordinary, 0), undefined, 'none', compatibility, ordered);
    assert.equal(content(baseline, 'command_output').replaceAll(ordinary, '[REDACTED]'), scenario.expected);
    assert.equal(cases, (fakeKey.length + 1) * routes.length);
  });
}

test('D56 measures a short authorization value by its token part', async () => {
  let cases = 0;
  async function cut(raw: string, ordered: boolean, credential: boolean) {
    const rows = [start, delta('stdout', raw)];
    const sdk = createScriptedCursorSdk({ ...compatibility, rows, result: { id: compatibility.result.id, status: 'cancelled' } }, { ordered });
    const displayed: string[] = [];
    return withCredentialRoute('none', sdk, async ({ instance }) => {
      const session = await instance.adapter.createSession(sessionInput);
      const output = events(await collect(session.startTurn(turn).outputs));
      const text = output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output'
        ? [event.payload.delta] : []).join('');
      assert.equal(displayed.join(''), text);
      assert.deepEqual(sdk.calls.wire, rows);
      return text;
    }, { ...(credential ? { mcpServers: shortAuthorization } : {}),
      displayPolicy(value, { field }) { if (field === 'command_output') displayed.push(value); return value; },
    });
  }
  for (const ordered of [false, true]) for (let length = 0; length <= 6; length++) {
    const raw = 'Authorization: Bearer ' + 'abc123'.slice(0, length);
    const twin = 'Authorization: Bearer ' + 'z'.repeat(length);
    assert.equal(await cut(raw, ordered, false), raw);
    assert.equal(await cut(twin, ordered, true), twin);
    assert.equal(await cut(raw, ordered, true), length >= 3 ? 'Authorization: [REDACTED]' : raw);
    cases++;
  }
  assert.equal(cases, 14);
});

// A diverging prefix of a key that stands alone is ordinary text (rule (2)). Where an MCP entry
// records the key as a scheme value's token, the final copy is a piece started inside that value and
// cut before its end, so D56's amended middle run replaces it.
const schemeRoutes: ReadonlySet<string> = new Set(['mcp-authorization', 'mcp-alternate-header', 'mcp-stdio-env']);
for (const kind of finalKinds) test(`D56 extending divergent ${kind} leaves a lone key's diverging prefix visible on every route`, async () => {
  let cases = 0;
  const prefix = fakeKey.slice(0, -1);
  const twin = ordinary.slice(0, -1);
  const tail = 'x season\n';
  for (const ordered of [false, true]) for (const length of [15, 16, 17]) {
    const control = await finalText(kind, prefix.slice(0, length), prefix + tail, ordered, 'none');
    assert.equal(control.text, prefix + tail);
    for (const route of routes) {
      const ordinary = await finalText(kind, twin.slice(0, length), twin + tail, ordered, route);
      const tested = await finalText(kind, prefix.slice(0, length), prefix + tail, ordered, route);
      assert.equal(ordinary.text, twin + tail);
      assert.equal(tested.text, (schemeRoutes.has(route) ? '[REDACTED]' : prefix) + tail, `${kind}, held ${length}, ${route}, ordered=${ordered}`);
      assert.deepEqual(tested.send, ordinary.send);
      assert.deepEqual(tested.effects, ordinary.effects);
      cases++;
    }
  }
  assert.equal(cases, 48);
});

test('D56 preserves the review’s ordinary hunter and authorization extensions', async () => {
  for (const kind of finalKinds) {
    for (const ordered of [false, true]) {
      assert.equal((await finalText(kind, 'h', 'hunting season\n', ordered, 'none',
        { extraSecretValues: ['hunter2'] })).text, 'hunting season\n');
      const options = { mcpServers: shortAuthorization };
      assert.equal((await finalText(kind, 'Authorization: B', 'Authorization: Bearer abc999\n', ordered, 'none',
        options)).text, 'Authorization: Bearer abc999\n');
    }
  }
});

test('the connection retry error class crosses every credential route through the guard', async () => {
  async function run(value: string, route: typeof routes[number] | 'none') {
    const seen: string[] = [];
    const fixture = { ...compatibility, rows: [] };
    const native = createScriptedCursorSdk(fixture);
    const sdk = { ...native, Agent: { ...native.Agent, async create(options: Parameters<typeof native.Agent.create>[0]) {
      const agent = await native.Agent.create(options);
      return { ...agent, send: (async (message, settings) => {
        settings?.local?.onConnectionStateChange?.({ state: 'reconnecting', attempt: 2,
          trigger: { errorClass: `Native ${value} error`, stallAborted: true } });
        return agent.send(message, settings);
      }) satisfies typeof agent.send };
    } } };
    return withCredentialRoute(route, sdk, async ({ instance }) => {
      const session = await instance.adapter.createSession(sessionInput);
      const output = events(await collect(session.startTurn(turn).outputs));
      const retry = output.flatMap((event) => event.type === 'runtime.retrying' ? [event.payload.error.context?.status] : []);
      return { retry, seen, writes: native.calls.send };
    }, { displayPolicy(value, context) { if (context.field === 'runtime.retry.errorClass') seen.push(value); return value; } });
  }

  const baseline = await run(ordinary, 'none');
  assert.deepEqual(baseline.retry, [`Native ${ordinary} error`]);
  let cases = 0;
  for (const route of routes) {
    const guarded = await run(fakeKey, route);
    const twin = await run(ordinary, route);
    assert.deepEqual(twin, baseline);
    assert.deepEqual(guarded.retry, ['Native [REDACTED] error']);
    assert.deepEqual(guarded.seen, guarded.retry);
    assert.deepEqual(guarded.writes, baseline.writes);
    cases++;
  }
  assert.equal(cases, 8);
});

test('D56 settlement scans inside the first half of a longer credential', async () => {
  const cases = [
    { held: 'abchunting', final: 'abchunting ground\n',
      secrets: ['abchunting_over_many_characters_as_a_secret_14', 'hunter2'], expected: 'abchunting ground\n' },
    { held: 'abchunter2', final: 'abchunter2 ground\n',
      secrets: ['abchunter2_over_many_characters_as_a_secret_14', 'hunter2_', 'hunter2'], expected: 'abc[REDACTED] ground\n' },
  ];
  let count = 0;
  for (const kind of finalKinds) for (const ordered of [false, true]) for (const scenario of cases) {
    const ordinary = 'zzzzzzzzzz'.slice(0, scenario.held.length);
    const tail = scenario.final.slice(scenario.held.length);
    const options = { extraSecretValues: scenario.secrets };
    assert.equal((await finalText(kind, scenario.held, scenario.final, ordered, 'none')).text, scenario.final);
    assert.equal((await finalText(kind, ordinary, ordinary + tail, ordered, 'none', options)).text, ordinary + tail);
    assert.equal((await finalText(kind, scenario.held, scenario.final, ordered, 'none', options)).text, scenario.expected);
    count++;
  }
  assert.equal(count, 12);
});

for (const kind of finalKinds) test(`D56 public ${kind} cannot assemble a protected prefix across native values`, async () => {
  const streamKind = kind === 'shell' ? 'command_output' : 'assistant_text';
  const recording = { ...compatibility, result: { id: compatibility.result.id, status: 'finished' as const } };
  const threshold = fakeKey.length / 2;
  let cases = 0;
  let shortHolds = 0;
  for (const ordered of [false, true]) for (const length of [threshold - 1, threshold, fakeKey.length]) {
    for (let split = 1; split < length; split++) {
      const key = fakeKey.slice(0, length);
      const twin = ordinary.slice(0, length);
      const rows = splitNativeValues(kind, 'begin ' + key.slice(0, split), key.slice(split) + ' end');
      const control = splitNativeValues(kind, 'begin ' + twin.slice(0, split), twin.slice(split) + ' end');
      assert.equal(content(await replay(rows, undefined, 'none', recording, ordered), streamKind), `begin ${key} end`);
      const expected = length < fakeKey.length ? `begin ${key} end` : 'begin [REDACTED] end';
      for (const route of routes) {
        const tested = await replay(rows, undefined, route, recording, ordered);
        const ordinary = await replay(control, undefined, route, recording, ordered);
        assert.equal(content(tested, streamKind), expected, `${kind}, length ${length}, split ${split}, ${route}, ordered=${ordered}`);
        assert.equal(content(ordinary, streamKind), `begin ${twin} end`);
        assert.deepEqual(tested.writes, ordinary.writes);
        cases++;
        if (split < threshold) shortHolds++;
      }
    }
  }
  assert.equal(cases, 960);
  assert.equal(shortHolds, 704);
});

test('D56 public authorization extensions measure the token across native values', async () => {
  const run = (first: string, second: string, ordered: boolean) => {
    const rows = splitNativeValues('shell', first, second);
    const sdk = createScriptedCursorSdk({ ...compatibility, rows, result: { id: compatibility.result.id, status: 'finished' } }, { ordered });
    return withCredentialRoute('none', sdk, async ({ instance }) => {
      const session = await instance.adapter.createSession(sessionInput);
      const result = events(await collect(session.startTurn(turn).outputs));
      assert.deepEqual(sdk.calls.wire, rows);
      return result.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output'
        ? [event.payload.delta] : []).join('');
    }, { mcpServers: shortAuthorization });
  };
  let cases = 0;
  let middle = 0;
  const header = 'Bearer abc123';
  for (const ordered of [false, true]) for (const length of [9, 10, header.length]) {
    for (let split = 1; split < length; split++) {
      const head = header.slice(0, split);
      const tail = header.slice(split, length);
      const twin = 'Bearer zzzzzz'.slice(0, length);
      // The second value starts inside the value, so a run there covering half the token is the
      // amended middle run, whatever follows it; under half, it stays ordinary.
      const expected = reference([{ value: 0, text: head }, { value: 1, text: tail + '\n' }], [header], { [header]: [{ at: 7, count: 6 }] });
      if (length < header.length && expected !== head + tail + '\n') middle++;
      assert.equal(await run(head, tail + '\n', ordered), expected);
      assert.equal(await run(twin.slice(0, split), twin.slice(split) + '\n', ordered), twin + '\n');
      cases++;
    }
  }
  assert.equal(cases, 58);
  assert.equal(middle, 14);
});
