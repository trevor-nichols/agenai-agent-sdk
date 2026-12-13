// ------------------------------------------------------------------------------------------------
//                d56CutInside.test.ts - Rule (4): a run that starts inside a protected value and stops before it ends is replaced from half the value, whatever follows - Dependencies: credentials, textChannels, streamCredentials, d56Reference
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createCodexCredentialStderr, openCodexStderr } from '../src/node/credentialStderr.js';
import { createCodexCredentialSet } from '../src/node/credentials.js';
import { projectCodexParts } from '../src/node/streamCredentials.js';
import { createCodexTextChannels, type CodexHeldText, type CodexTextHold } from '../src/node/textChannels.js';
import { d56Reference } from './support/d56Reference.js';

const KEY = 'test-value-0000-cut-inside-32-ch';
const TOKEN = 'test-value-0000-scheme-inside-tk';
const SCHEMED = `Bearer ${TOKEN}`;
const OPAQUE = `Vendor ${TOKEN}`;
const hold = (item: string): CodexTextHold => ({ thread: 'thread', item, stream: 'command_output', channel: 'text', source: { method: 'item/commandExecution/outputDelta', params: {} } });
const joined = (pieces: readonly CodexHeldText[]) => pieces.map(({ text }) => text).join('');

/** A piece that arrives after its item ended, a native value of its own. */
function lateStreamed(value: string, run: string, credentials = createCodexCredentialSet({ values: [value] })): string {
  const channels = createCodexTextChannels(credentials);
  joined(channels.streamed(hold('item'), `export VALUE=${value}\n`));
  joined(channels.ended((each) => each.item === 'item'));
  return joined(channels.streamed(hold('item'), run)) + joined(channels.ended((each) => each.item === 'item'));
}

test('every run that starts inside a protected value and stops before its end is replaced exactly from half the value, or half a scheme value\'s token, whatever follows it, in a piece, a late stream piece and the oracle', () => {
  const wrong: string[] = [];
  let cases = 0;
  for (const [value, token, header] of [[KEY, KEY, false], [OPAQUE, OPAQUE, false], [SCHEMED, TOKEN, true], [SCHEMED, TOKEN, false]] as const) {
    const credentials = createCodexCredentialSet({ values: header ? [] : [value] });
    if (header) credentials.learnConfiguration({ config: { mcp_servers: { example: { http_headers: { Authorization: value } } } } });
    const tokenPositions = Array.from(token, (_, index) => value.indexOf(token) + index);
    const schemes = token === value ? new Map<string, string>() : new Map([[value, token]]);
    for (let from = 1; from < value.length; from += 1) {
      for (let to = from + 1; to < value.length; to += 1) {
        const run = value.slice(from, to);
        // The run cut where it ends, and the run followed by other text in the same piece.
        for (const after of ['', '\nnext line']) {
          const covered = tokenPositions.filter((position) => from <= position && position < to);
          const expected = `${covered.length * 2 >= token.length ? '[REDACTED]' : run}${after}`;
          const shown = {
            piece: projectCodexParts([run + after], credentials.values())[0]!.text,
            stream: lateStreamed(value, run + after, credentials),
            oracle: d56Reference([{ value: 0, text: run + after }], credentials.values(), schemes).parts[0],
          };
          cases += 1;
          for (const [where, text] of Object.entries(shown)) if (text !== expected) wrong.push(`${where} ${from}..${to} of ${value.length}${after ? ' then text' : ''}: ${text}`);
        }
      }
    }
  }
  assert.deepEqual({ cases, wrong: wrong.slice(0, 8), count: wrong.length }, { cases: 2 * (465 + 703 + 703 + 703), wrong: [], count: 0 });
});

test("Cursor's cases: 28 of a 32-character key's characters, cut before its end or followed by `next line`, are replaced", () => {
  const run = KEY.slice(2, 30);
  assert.deepEqual([projectCodexParts([run], [KEY])[0]!.text, lateStreamed(KEY, run)], ['[REDACTED]', '[REDACTED]']);
  assert.deepEqual([projectCodexParts([`${run}\nnext line`], [KEY])[0]!.text, lateStreamed(KEY, `${run}\nnext line`)],
    ['[REDACTED]\nnext line', '[REDACTED]\nnext line']);
});

test('stderr retains the learned token positions when it translates text into UTF-8 bytes', () => {
  const credentials = createCodexCredentialSet();
  credentials.learnConfiguration({ config: { mcp_servers: { example: { http_headers: { Authorization: 'Öx keyId=xx' } } } } });
  const stderr = (text: string) => {
    const chunks: Uint8Array[] = [];
    const stream = openCodexStderr(createCodexCredentialStderr((chunk) => chunks.push(chunk), credentials))!;
    stream.write(Buffer.from(text));
    stream.end();
    return Buffer.concat(chunks).toString();
  };
  assert.equal(stderr('x key.'), 'x key.');
  assert.equal(stderr('x keyI.'), '[REDACTED].');
});
