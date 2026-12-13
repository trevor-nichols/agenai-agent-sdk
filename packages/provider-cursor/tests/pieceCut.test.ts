// ------------------------------------------------------------------------------------------------
//                pieceCut.test.ts - A piece started and cut inside a key, then other output (review 44 B)
// ------------------------------------------------------------------------------------------------
// D56 as amended 2026-11-27: where rule (4) applies (every piece published apart from its channel's
// guarded stream), a run that starts inside a protected value and ends before the value does is
// replaced when it is at least half the value, "so a piece that is both started and cut inside a
// value never shows most of it". A chunk after the result is such a piece (shellStreams.ts). Here
// the output by call ID carries the whole key, the result follows, a resent piece starts and is cut
// inside the key, and new output follows it. The control ends the view at the piece.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createScriptedCursorSdk, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { collect, events, fakeKey, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';

const say = (line: string) => process.stdout.write(`# ${line}\n`);
const callId = 'shell-review44b-piece';
const args = { command: 'printenv CURSOR_API_KEY' };
const row = (payload: Record<string, unknown>): CursorSdkFixtureRow => ({ source: 'delta', payload } as CursorSdkFixtureRow);
const started = row({ type: 'tool-call-started', callId, modelCallId: 'model', toolCall: { type: 'shell', args } });
const I = (content: string) => row({ type: 'shell-tool-call-delta', callId, modelCallId: 'model', stream: 'stdout', content });
const F = (stdout: string) => row({ type: 'tool-call-completed', callId, modelCallId: 'model',
  toolCall: { type: 'shell', args, result: { status: 'success', value: { exitCode: 0, stdout, stderr: '', executionTime: 1, signal: '' } } } });

async function commandOutput(rows: CursorSdkFixtureRow[]) {
  const sdk = createScriptedCursorSdk({ ...compatibility, version: '1.5.2', rows: [started, ...rows] });
  const { registry, instance } = await open({ settingSources: [], sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    return events(await collect(session.startTurn(turn).outputs))
      .flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output' ? [event.payload.delta] : []).join('');
  } finally { await registry.dispose(); }
}

const half = Math.ceil(fakeKey.length / 2);
const longestRun = (text: string) => {
  let best = 0;
  for (let at = 0; at < fakeKey.length; at++) for (let end = fakeKey.length; end > at + best; end--) if (text.includes(fakeKey.slice(at, end))) { best = end - at; break; }
  return best;
};
const text = `out ${fakeKey} end\n`;

test('R44-P a resent piece started and cut inside the key, then other output', async () => {
  const wrong: string[] = [];
  for (const [from, to] of [[5, 26], [5, 33], [8, 30], [6, 22]] as const) {
    const control = await commandOutput([I(text.slice(0, 9)), I(text.slice(9)), F(text), I(text.slice(from, to))]);
    const published = await commandOutput([I(text.slice(0, 9)), I(text.slice(9)), F(text), I(text.slice(from, to)), I('next line\n')]);
    say(`piece ${from}..${to} (${to - from} of ${fakeKey.length} key characters): at the view's end ${JSON.stringify(control)} (run ${longestRun(control)}); `
      + `then other output ${JSON.stringify(published)} (run ${longestRun(published)})`);
    if (longestRun(published) >= half) wrong.push(`${from}..${to}`);
  }
  assert.deepEqual(wrong, []);
});
