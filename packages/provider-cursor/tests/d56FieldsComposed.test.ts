// ------------------------------------------------------------------------------------------------
//                d56FieldsComposed.test.ts - Composed native values, Task labels and placeholders at field bounds
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { AGENT_PROTOCOL_TEXT_MAX_LENGTH } from '@agen-ai/agent-protocol';
import type { CursorSdkFixtureRow } from '../src/testing/index.js';
import { collect, events, fakeKey, turn } from './support.js';
import { atCut, exits } from './support/cutReplay.js';
import { reference, referenceBounded } from './support/d56Oracle.js';
import { fitCursorText, settleCursorFields } from '../src/node/textGuard.js';
import { routes } from './support/credentialRoutes.js';
import { local } from './support/installed.js';
import { compatibility } from './support/recordings.js';
import { shell, delta, shortSecrets } from './support/d56FieldRows.js';

function composedValues(kind: 'write' | 'task', first: string, second: string): CursorSdkFixtureRow[] {
  const id = { callId: `d56-composed-${kind}`, modelCallId: shell.modelCallId };
  if (kind === 'write') {
    const args = { path: 'report.txt', fileText: first, returnFileContentAfterWrite: true };
    return [
      { source: 'delta', payload: { ...id, type: 'tool-call-started', toolCall: { type: 'write', args } } },
      { source: 'delta', payload: { ...id, type: 'tool-call-completed', toolCall: { type: 'write', args,
        result: { status: 'success', value: { path: args.path, linesCreated: 1, fileSize: second.length, fileContentAfterWrite: second } },
      } } },
    ];
  }
  const args = { description: 'Review', prompt: 'Inspect the fixture' };
  return [
    { source: 'delta', payload: { ...id, type: 'tool-call-started', toolCall: { type: 'task', args } } },
    { source: 'delta', payload: { ...id, type: 'tool-call-completed', toolCall: { type: 'task', args,
      result: { status: 'success', value: { agentId: 'native-composed-child', isBackground: false, backgroundReason: 'unspecified',
        conversationSteps: [{ assistantMessage: { text: first } }], resultSuffix: second } },
    } } },
  ];
}

for (const kind of ['write', 'task'] as const) {
  test(`D56 preserves both native values in composed ${kind} output`, async () => {
    const twin = 'Z'.repeat(fakeKey.length);
    const streamKind = kind === 'write' ? 'file_change_output' : 'assistant_text';
    let cases = 0;
    for (const ordered of [false, true]) for (const smallBound of [false, true]) {
      for (const source of [fakeKey, twin]) for (let split = 0; split <= fakeKey.length; split++) {
        for (const suffix of [source.slice(split) + ' tail', '\nordinary text']) {
          const values = ['before ' + source.slice(0, split), suffix];
          const rows = composedValues(kind, values[0]!, values[1]!);
          const output = await atCut(compatibility, rows, 'finish', ordered, [fakeKey], { smallBound });
          const visible = output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === streamKind
            ? [event.payload.delta] : []).join('');
          assert.equal(visible, reference(values.map((text, value) => ({ text, value })), [fakeKey]), JSON.stringify({ ordered, smallBound, split }));
          cases++;
        }
      }
    }
    assert.equal(cases, 528);
  });
}

test('D56 settles a native summary string before adding its separator', async () => {
  const args = { command: 'printf fixture', workingDirectory: '/outside-workspace' };
  const message = fakeKey.slice(0, -1);
  const rows: CursorSdkFixtureRow[] = [{ source: 'delta', payload: { ...shell, type: 'tool-call-completed',
    toolCall: { type: 'shell', args, result: { status: 'error', error: { message } } } } }];
  const output = await atCut(compatibility, rows, 'finish', true, [fakeKey]);
  const item = output.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
  assert(item?.type === 'item.completed');
  assert.equal(item.payload.summary, reference([message, '\n', args.workingDirectory].map((text, value) => ({ text, value })), [fakeKey]));
});

test('the installed Cursor executor preserves composed file and Task boundaries', async (t) => {
  const values = ['before ' + fakeKey.slice(0, -1), '\nordinary text'];
  const application = await local(t, async (send) => {
    for (const kind of ['write', 'task'] as const) {
      for (const row of composedValues(kind, values[0]!, values[1]!)) {
        assert(row.source === 'delta');
        await send(row.payload);
      }
    }
  });
  const session = await application.instance.adapter.createSession(application.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  const expected = reference(values.map((text, value) => ({ text, value })), [fakeKey]);
  for (const streamKind of ['file_change_output', 'assistant_text'] as const) {
    assert.equal(output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === streamKind
      ? [event.payload.delta] : []).join(''), expected);
  }
  assert.equal(output.at(-1)?.type, 'turn.completed');
});

test('D56 fits nested masks in Task labels and derives progress from published text', async () => {
  const inner = 'FIXTURE_KEY';
  const head = fakeKey.slice(0, -2);
  const wide = 'x'.repeat(200 - head.length) + head + '!';
  let cases = 0;
  for (const ordered of [false, true]) for (const smallBound of [false, true]) {
    for (const exit of exits) for (const credentialRoute of routes) {
      for (const name of ['Inspect ' + head + ' ', 'Inspect ' + 'Z'.repeat(head.length) + ' ', wide]) {
        const id = { callId: 'bounded-child', modelCallId: shell.modelCallId };
        const rows: CursorSdkFixtureRow[] = [
          { source: 'delta', payload: { ...id, type: 'tool-call-started',
            toolCall: { type: 'task', args: { description: name, prompt: name } } } },
          { source: 'delta', payload: { ...id, type: 'tool-call-delta',
            taskUpdate: { type: 'text-delta', text: 'Inspect ' + head + ' ' } } },
        ];
        const output = await atCut(compatibility, rows, exit, ordered, credentialRoute === 'declared' ? [inner, fakeKey] : [inner],
          { credentialRoute, smallBound });
        const secrets = [inner, fakeKey];
        const label = JSON.stringify({ ordered, smallBound, exit, credentialRoute, name });
        const visible = output.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
        assert.equal(visible, reference([{ value: 0, text: 'Inspect ' + head + ' ' }], secrets), label);
        const nodes = output.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node] : []);
        assert(nodes.length >= 2, label);
        for (const node of nodes) {
          assert.equal(node.title, referenceBounded([name], secrets, { limit: 200, trim: true }), label);
          assert.equal(node.objective, referenceBounded([name], secrets, { limit: 4_000, trim: true }), label);
        }
        assert.equal(nodes.at(-1)?.progress, visible.trim(), label);
        cases++;
      }
    }
  }
  assert.equal(cases, 576);
});

test('D56 fits the compaction preview from the whole settlement', async () => {
  const head = fakeKey.slice(0, -2);
  const secrets = [fakeKey, 'FIXTURE_KEY'];
  let cases = 0;
  for (const ordered of [false, true]) for (const source of [head, 'Z'.repeat(head.length)]) {
    const summary = 'a'.repeat(500 - head.length) + source + '!!';
    const rows: CursorSdkFixtureRow[] = [
      { source: 'delta', payload: { type: 'summary-started' } },
      { source: 'delta', payload: { type: 'summary', summary } },
      { source: 'delta', payload: { type: 'summary-completed' } },
    ];
    const output = await atCut(compatibility, rows, 'finish', ordered, secrets);
    const item = output.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'context_compaction');
    assert(item?.type === 'item.completed' && item.payload.itemKind === 'context_compaction');
    assert.equal(item.payload.summary, reference([{ value: 0, text: summary }], secrets));
    assert.equal(item.payload.details?.summaryPreview, referenceBounded([summary], secrets, { limit: 500, trim: true }));
    cases++;
  }
  assert.equal(cases, 4);
});

test('D56 keeps a placeholder whole at character and byte bounds', () => {
  const raw = '🍏'.repeat(3) + 'TOKEN';
  for (const byteLimit of [13, 16, 21]) {
    const bound = { byteLimit };
    const projected = fitCursorText(settleCursorFields({ secrets: ['TOKEN'] }, [raw]), bound).text;
    assert.equal(projected, referenceBounded([raw], ['TOKEN'], bound));
    assert(!projected.includes('[RE'), projected);
  }
  assert.equal(fitCursorText(settleCursorFields({ secrets: ['TOKEN'] }, [raw]), { byteLimit: 22 }).text, '🍏🍏🍏[REDACTED]');
  let cases = 0;
  for (const secret of shortSecrets) for (const value of [secret, 'Q'.repeat(secret.length)]) {
    const text = '  éé' + value + '  ';
    for (let byteLimit = 0; byteLimit <= 18; byteLimit++) {
      const bounds = { byteLimit, trim: true };
      assert.equal(fitCursorText(settleCursorFields({ secrets: [secret] }, [text]), bounds).text, referenceBounded([text], [secret], bounds));
      cases++;
    }
  }
  assert.equal(cases, 190);
});

test('stream chunking keeps a generated placeholder whole at the protocol delta boundary', async () => {
  const prefix = 'w'.repeat(AGENT_PROTOCOL_TEXT_MAX_LENGTH - 3);
  const source = prefix + fakeKey + ' done';
  let cases = 0;
  for (const ordered of [false, true]) for (const smallBound of [false, true]) {
    const rows: CursorSdkFixtureRow[] = [
      { source: 'delta', payload: { ...shell, type: 'tool-call-started', toolCall: { type: 'shell', args: { command: 'fixture' } } } },
      delta(source),
      { source: 'delta', payload: { ...shell, type: 'tool-call-completed', toolCall: { type: 'shell', args: { command: 'fixture' },
        result: { status: 'success', value: { exitCode: 0, stdout: source, stderr: '', signal: '', executionTime: 1 } },
      } } },
    ];
    const output = await atCut(compatibility, rows, 'finish', ordered, [fakeKey], { smallBound });
    assert.deepEqual(output.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []),
      [prefix, '[REDACTED] done']);
    cases++;
  }
  assert.equal(cases, 4);
});

test('canonical Task progress budgets content after leading stream whitespace', async () => {
  const whitespace = ' '.repeat(2_400);
  const text = 'child progress after whitespace';
  const id = { callId: 'progress-whitespace', modelCallId: shell.modelCallId };
  const args = { description: 'Review fixture', prompt: 'Read the source' };
  const rows: CursorSdkFixtureRow[] = [
    { source: 'delta', payload: { ...id, type: 'tool-call-started', toolCall: { type: 'task', args } } },
    ...[whitespace, text].map((value): CursorSdkFixtureRow => ({ source: 'delta', payload: {
      ...id, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: value },
    } })),
    { source: 'delta', payload: { ...id, type: 'tool-call-completed', toolCall: { type: 'task', args,
      result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified' } },
    } } },
  ];
  let cases = 0;
  for (const ordered of [false, true]) for (const smallBound of [false, true]) {
    const output = await atCut(compatibility, rows, 'finish', ordered, [fakeKey], { smallBound });
    assert.equal(output.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join(''), whitespace + text);
    assert.equal(output.findLast((event) => event.type === 'collaboration.updated')?.payload.node.progress, text);
    cases++;
  }
  assert.equal(cases, 4);
});
