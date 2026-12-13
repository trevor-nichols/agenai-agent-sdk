// ------------------------------------------------------------------------------------------------
//                credentialStreamOutputs.test.ts - A key split across a command's outputs, and across two blocks (checklist 6)
// ------------------------------------------------------------------------------------------------
// A key split across a command's stdout and stderr, one public stream, and across two blocks, each its own item and public
// stream, at every split, against the D56 oracle (tests/credentialStreams.test.ts).

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { expectedStream } from './support/credentialOracle.js';
import { items, splitCovered, turnEvents, twoBlocks, VALUES } from './support/credentialStreamBlocks.js';
import { editedRecording } from './support/recordings.js';
import { CREDENTIAL, ORDINARY } from './support/routes.js';

test('a key split across a command\'s stdout and stderr, at every split: one stream, so the key is replaced whole; its twin is untouched', { timeout: 300_000 }, async (t) => {
  const command = (stdout: string, stderr: string) => editedRecording('native-turn', (events) => {
    Object.assign(events[23]!.message.tool_use_result, { stdout, stderr });
  });
  const output = (events: readonly AgentEvent[]) => events.filter((event) => event.type === 'content.delta'
    && (event.payload as { streamKind: string }).streamKind === 'command_output').map((event) => (event.payload as { delta: string }).delta).join('');
  for (let at = 1; at < CREDENTIAL.length; at += 1) {
    const [stdout, stderr] = [`tail ${CREDENTIAL.slice(0, at)}`, `${CREDENTIAL.slice(at)} rest`];
    const expected = expectedStream(VALUES, `${stdout}${stderr}`, [{ start: 0, text: stdout }, { start: stdout.length, text: stderr }]);
    assert.ok(output(await turnEvents(t, command(stdout, stderr))).startsWith(expected), `split at ${at}`);
    assert.ok(output(await turnEvents(t, command(`tail ${ORDINARY.slice(0, at)}`, `${ORDINARY.slice(at)} rest`))).startsWith(`tail ${ORDINARY} rest`));
  }
});

test('two blocks are two items, each its own public stream: at every split each item is what the oracle computes for it', { timeout: 300_000 }, async (t) => {
  for (let at = 1; at < CREDENTIAL.length; at += 1) {
    const parts = [`Key: ${CREDENTIAL.slice(0, at)}`, `${CREDENTIAL.slice(at)} and done.`];
    const found = items(await turnEvents(t, twoBlocks(parts[0]!, parts[1]!))).slice(0, 2).map((entry) => entry.text);
    assert.deepEqual(found, parts.map((part) => expectedStream(VALUES, part, [{ start: 0, text: part }])), `split at ${at}`);
    splitCovered(found, at);
    const twins = [`Key: ${ORDINARY.slice(0, at)}`, `${ORDINARY.slice(at)} and done.`];
    assert.deepEqual(items(await turnEvents(t, twoBlocks(twins[0]!, twins[1]!))).slice(0, 2).map((entry) => entry.text), twins);
  }
});
