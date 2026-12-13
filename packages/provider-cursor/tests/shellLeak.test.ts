// ------------------------------------------------------------------------------------------------
//                shellLeak.test.ts - A chunk by call ID that restarts inside published output shows no key
// ------------------------------------------------------------------------------------------------
// The protected key is the explicit API key. Cursor's result carries the whole output with the key
// in it; a chunk by call ID that then restarts inside that output repeats the key's tail.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createScriptedCursorSdk, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { collect, events, fakeKey, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';

const callId = 'shell-restart';
const args = { command: 'printenv CURSOR_API_KEY' };
const row = (payload: Record<string, unknown>): CursorSdkFixtureRow => ({ source: 'delta', payload } as CursorSdkFixtureRow);
const started = row({ type: 'tool-call-started', callId, modelCallId: 'model', toolCall: { type: 'shell', args } });
const identified = (content: string) => row({ type: 'shell-tool-call-delta', callId, modelCallId: 'model', stream: 'stdout', content });
const legacy = (data: string) => row({ type: 'shell-output-delta', event: { case: 'stdout', value: { data } } });
const completed = (stdout: string) => row({ type: 'tool-call-completed', callId, modelCallId: 'model',
  toolCall: { type: 'shell', args, result: { status: 'success', value: { exitCode: 0, stdout, stderr: '', executionTime: 1, signal: '' } } } });

async function commandOutput(rows: CursorSdkFixtureRow[]) {
  const sdk = createScriptedCursorSdk({ ...compatibility, version: '1.5.2', rows: [started, ...rows] });
  const { registry, instance } = await open({ settingSources: [], sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    return events(await collect(session.startTurn(turn).outputs))
      .flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output' ? [event.payload.delta] : []);
  } finally { await registry.dispose(); }
}

const text = `${fakeKey}\n`;
const half = Math.ceil(fakeKey.length / 2);

test('a restart inside published output publishes no part of the key', async () => {
  for (const [label, rows, expected] of [
    // A restart is no native shape. Its bytes differ from the result's at its offset, so it publishes
    // whole in a late view of its own, where D56 guards the key's tail at the start.
    ['the result, then only a tail by call ID', [completed(text), identified(text.slice(1))], ['[REDACTED]\n', '[REDACTED]\n']],
    ['a head by call ID, the result, then an overlapping tail', [identified(text.slice(0, 10)), completed(text), identified(text.slice(5))],
      ['[REDACTED]', '\n', '[REDACTED]\n']],
    // From 1.5.0 the callback's text is never published, and the rest by call ID, missing its head at
    // its source's offset, disagrees with the result there and publishes whole.
    ['a head by callback, the result, then the rest by call ID', [legacy(text.slice(0, 1)), completed(text), identified(text.slice(1))],
      ['[REDACTED]\n', '[REDACTED]\n']],
    // Cursor's resend repeats the whole output, which carries the whole key.
    ['the whole output by call ID, the result, then the output resent', [identified(text), completed(text), identified(text)],
      ['[REDACTED]\n', '[REDACTED]\n']],
    // A partial resend lines up after the whole output and continues the stream; as a chunk after
    // the result it is a piece published apart, so D56's rule (4) guards the key's tail at its start.
    ['the whole output by call ID, the result, then an overlapping tail', [identified(text), completed(text), identified(text.slice(1))],
      ['[REDACTED]\n', '[REDACTED]\n']],
  ] as const) {
    const published = await commandOutput([...rows]);
    for (let from = 0; from + half <= fakeKey.length; from++) {
      assert(!published.join('').includes(fakeKey.slice(from, from + half)), `${label}: ${JSON.stringify(published)}`);
    }
    assert.deepEqual(published, expected, label);
  }
});

// Review 43 B's partial resend: the output by call ID split inside the key at every position, the
// result, then the second chunk resent. Half the key or more never shows.
test('a partial resend after the whole output shows no half of the key at any split', async () => {
  const output = `out ${fakeKey} end\n`;
  for (let at = 5; at < 4 + fakeKey.length; at++) {
    const published = (await commandOutput([identified(output.slice(0, at)), identified(output.slice(at)), completed(output),
      identified(output.slice(at))])).join('');
    for (let from = 0; from + half <= fakeKey.length; from++) {
      assert(!published.includes(fakeKey.slice(from, from + half)), `split at ${at}: ${JSON.stringify(published)}`);
    }
  }
});
