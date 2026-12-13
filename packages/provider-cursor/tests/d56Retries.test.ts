// ------------------------------------------------------------------------------------------------
//                 d56Retries.test.ts - Native value boundaries at Cursor checkpoint retries
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { SDKConnectionState } from '@cursor/sdk';
import type { CursorSdkFixtureRow } from '../src/testing/index.js';
import { collect, events, fakeKey, turn } from './support.js';
import { atCut, exits } from './support/cutReplay.js';
import { routes } from './support/credentialRoutes.js';
import { reference } from './support/d56Oracle.js';
import { local } from './support/installed.js';
import { compatibility } from './support/recordings.js';

const retry = { state: 'reconnecting', attempt: 2, trigger: { errorClass: 'RetriableError', stallAborted: true } } satisfies SDKConnectionState;
const surfaces = ['root assistant', 'root reasoning', 'child assistant', 'child reasoning'] as const;
type Surface = typeof surfaces[number];

function delta(surface: Surface, text: string): CursorSdkFixtureRow {
  const update = { type: surface.endsWith('assistant') ? 'text-delta' as const : 'thinking-delta' as const, text };
  return { source: 'delta', payload: surface.startsWith('root') ? update : {
    type: 'tool-call-delta', callId: 'retry-child', modelCallId: 'retry-model', taskUpdate: update,
  } };
}

function content(output: Awaited<ReturnType<typeof atCut>>) {
  return output.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
}

test('a native assistant final copy reconciles the root item across a retry', async () => {
  const first = 'Before reconnect. ';
  const second = 'After reconnect. ';
  const finalText = first + second + 'Native final extension.';
  let cases = 0;
  for (const smallBound of [false, true]) for (const ordered of [false, true]) {
    const replacement = delta('root assistant', second);
    const output = await atCut(compatibility, [delta('root assistant', first), replacement], 'finish', ordered, [], {
      smallBound, finalText, connectionAt: { row: replacement, state: retry },
    });
    const chunks = output.filter((event) => event.type === 'content.delta');
    assert.equal(content(output), finalText);
    assert.equal(new Set(chunks.map(({ payload }) => payload.itemId)).size, 1);
    assert.deepEqual(output.filter((event) => event.type === 'item.completed').map(({ payload }) => payload.status), ['completed']);
    cases++;
  }
  assert.equal(cases, 4);
});

test('a checkpoint retry settles shell channel values and preserves terminal output', async () => {
  const id = { callId: 'retry-shell', modelCallId: 'retry-model' };
  const args = { command: 'fixture' };
  let cases = 0;
  for (const kind of ['stdout', 'stderr'] as const) for (const smallBound of [false, true]) for (const ordered of [false, true]) {
    for (const token of [fakeKey, 'Z'.repeat(fakeKey.length)]) {
      const first = 'Shell: ' + token.slice(0, -2);
      const second = ' recovery ' + token;
      const extension = ' native result.';
      const chunk = (data: string): CursorSdkFixtureRow => ({ source: 'delta',
        payload: { type: 'shell-output-delta', event: { case: kind, value: { data } } } });
      const replacement = chunk(second);
      const rows: CursorSdkFixtureRow[] = [
        { source: 'delta', payload: { ...id, type: 'tool-call-started', toolCall: { type: 'shell', args } } },
        chunk(first), replacement,
        { source: 'delta', payload: { ...id, type: 'tool-call-completed', toolCall: { type: 'shell', args,
          result: { status: 'success', value: { stdout: '', stderr: '', exitCode: 0, signal: '', executionTime: 1,
            [kind]: first + second + extension } },
        } } },
      ];
      const output = await atCut(compatibility, rows, 'finish', ordered, [fakeKey], {
        smallBound, connectionAt: { row: replacement, state: retry },
      });
      assert.equal(content(output), reference([{ value: 0, text: first }, { value: 1, text: second + extension }], [fakeKey]));
      const completion = output.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
      assert(completion?.type === 'item.completed' && completion.payload.itemKind === 'command_execution');
      assert.equal(completion.payload.details?.exitCode, 0);
      assert.equal(completion.payload.status, 'completed');
      cases++;
    }
  }
  assert.equal(cases, 16);
});

test('a committed Cursor retry settles the old attempt and continues its public stream', async () => {
  let cases = 0;
  for (const surface of surfaces) for (const smallBound of [false, true]) for (const ordered of [false, true]) {
    for (const credentialRoute of routes) for (const exit of exits) {
      for (const token of [fakeKey, 'Z'.repeat(fakeKey.length)]) {
        const threshold = Math.ceil(token.length / 2);
        const first = 'key: ' + token.slice(0, threshold + 1);
        const second = 'Here is the key: ' + token + '.';
        const regeneration = delta(surface, second);
        const rows = [delta(surface, first), regeneration];
        const output = await atCut(compatibility, rows, exit, ordered, [], {
          smallBound, credentialRoute, connectionAt: { row: regeneration, state: retry },
        });
        const expected = reference([{ value: 0, text: first }, { value: 1, text: second }], [fakeKey]);
        assert.equal(content(output), expected, JSON.stringify({ surface, smallBound, ordered, exit, credentialRoute }));
        assert.equal(output.filter((event) => event.type === 'runtime.retrying').length, 1);
        if (surface.startsWith('child')) {
          const node = output.findLast((event) => event.type === 'collaboration.updated');
          assert.equal(node?.payload.node.progress, expected);
        }
        cases++;
      }
    }
  }
  assert.equal(cases, 1_536);
});

test('a continuation suffix at the beginning of each retry value follows the raw oracle', async () => {
  let cases = 0;
  for (const surface of surfaces) for (const smallBound of [false, true]) for (const ordered of [false, true]) {
    for (const token of [fakeKey, 'Z'.repeat(fakeKey.length)]) for (let cut = 1; cut < token.length; cut++) {
      for (const gap of ['', '!']) {
        const first = 'cut: ' + token.slice(0, cut) + gap;
        const second = token.slice(cut) + ' continued';
        const left = delta(surface, second.slice(0, 1));
        const rows = [delta(surface, first), left, delta(surface, second.slice(1))];
        const output = await atCut(compatibility, rows, 'finish', ordered, [fakeKey], {
          smallBound, connectionAt: { row: left, state: retry },
        });
        assert.equal(content(output), reference([{ value: 0, text: first }, { value: 1, text: second }], [fakeKey]),
          JSON.stringify({ surface, smallBound, ordered, cut, gap }));
        cases++;
      }
    }
  }
  assert.equal(cases, 1_984);
});

test('installed Cursor executor retry states cut reasoning and assistant without treating connected as a retry', async (t) => {
  for (const surface of surfaces) {
    const a = 'key: ' + fakeKey.slice(0, -2);
    const b = 'Restarted ' + fakeKey + '.';
    const connect = delta(surface, fakeKey.slice(-2));
    const app = await local(t, async (send, connection) => {
      const first = delta(surface, a);
      const last = delta(surface, b);
      assert(first.source === 'delta' && last.source === 'delta' && connect.source === 'delta');
      await send(first.payload);
      connection({ state: 'connected' });
      await send(connect.payload);
      await send(first.payload);
      connection(retry);
      await send(last.payload);
    });
    const session = await app.instance.adapter.createSession(app.input);
    const output = events(await collect(session.startTurn(turn).outputs));
    assert.equal(content(output), reference([{ value: 0, text: a + fakeKey.slice(-2) + a }, { value: 1, text: b }], [fakeKey]));
    assert.equal(output.at(-1)?.type, 'turn.completed');
  }
});
