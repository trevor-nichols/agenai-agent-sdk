// ------------------------------------------------------------------------------------------------
//                d56SeparatePieces.test.ts - A piece published apart from its guarded stream is a native value of its own under D56, and a padded value keeps its scheme - Dependencies: credentials, textChannels, streamCredentials
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createCodexCredentialSet } from '../src/node/credentials.js';
import { projectCodexParts } from '../src/node/streamCredentials.js';
import { createCodexTextChannels, type CodexHeldText, type CodexTextHold } from '../src/node/textChannels.js';

const KEY = 'test-value-0000-separate-pieces-k';
const hold = (item: string): CodexTextHold => ({ thread: 'thread', item, stream: 'command_output', channel: 'text', source: { method: 'item/commandExecution/outputDelta', params: {} } });
const joined = (pieces: readonly CodexHeldText[]) => pieces.map(({ text }) => text).join('');

test("a piece that arrives after its item ended is a native value of its own: a start holding half the key's end or more is replaced, less is not", () => {
  const shown = (late: string) => {
    const channels = createCodexTextChannels(createCodexCredentialSet({ values: [KEY] }));
    const settled = joined(channels.streamed(hold('item'), `export KEY=${KEY}\n`)) + joined(channels.ended((each) => each.item === 'item'));
    return { settled, late: joined(channels.streamed(hold('item'), late)) + joined(channels.ended((each) => each.item === 'item')) };
  };
  const half = Math.ceil(KEY.length / 2);
  assert.deepEqual([shown(`${KEY.slice(1)} done\n`), shown(`${KEY.slice(-half)} done\n`), shown(`${KEY.slice(-(half - 1))} done\n`)], [
    { settled: 'export KEY=[REDACTED]\n', late: '[REDACTED] done\n' },
    { settled: 'export KEY=[REDACTED]\n', late: '[REDACTED] done\n' },
    { settled: 'export KEY=[REDACTED]\n', late: `${KEY.slice(-(half - 1))} done\n` },
  ]);
});

test("a divergent final copy, published apart from the stream, has its start guarded: half the key's end or more is replaced", () => {
  const half = Math.ceil(KEY.length / 2);
  const [long, short] = [`${KEY.slice(-half)} tail`, `${KEY.slice(-(half - 1))} tail`].map((part) => projectCodexParts([part], [KEY])[0]!.text);
  assert.deepEqual({ long, short }, { long: '[REDACTED] tail', short: `${KEY.slice(-(half - 1))} tail` });
});

test("an environment value padded with whitespace has its scheme decided on the trimmed value: the token is protected alone", () => {
  const token = 'test-value-0000-padded-scheme-tok';
  const credentials = createCodexCredentialSet({ env: { OPENAI_API_KEY: `  Bearer ${token}\t` } });
  assert.equal(credentials.replace(`the token ${token} alone`), 'the token [REDACTED] alone');
});
