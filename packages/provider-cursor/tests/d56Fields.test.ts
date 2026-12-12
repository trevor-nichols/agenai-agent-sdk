// ------------------------------------------------------------------------------------------------
//                d56Fields.test.ts - Separate public fields through the Cursor driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { CursorSdkFixtureRow } from '../src/testing/index.js';
import { fakeKey, sessionInput, turn } from './support.js';
import { atCut, exits } from './support/cutReplay.js';
import { referenceBounded, referenceFields } from './support/d56Oracle.js';
import { cursorPublishedText } from '../src/node/textGuard.js';
import { createCursorCredentialGuard } from '../src/node/credentials.js';
import { createCursorDisplay } from '../src/node/display.js';
import { createCursorPublication } from '../src/node/publication.js';
import { compatibility } from './support/recordings.js';
import { shell, delta, shortSecrets } from './support/d56FieldRows.js';

test('short credentials fit guarded fields at their real bounds', async () => {
  const error = 'ERR boom';
  const remaining = 2_000 - error.length - 1;
  const route = '/outside/';
  let cases = 0;
  for (const ordered of [false, true]) for (const smallBound of [false, true]) {
    for (const secret of shortSecrets) for (const value of [secret, 'Q'.repeat(secret.length)]) {
      const command = 'x'.repeat(2_000 - value.length) + value + ' tail';
      const cwd = route + 'y'.repeat(remaining - route.length - value.length) + value;
      const label = '   ' + 'z'.repeat(200 - value.length) + value + '  ';
      const rows: CursorSdkFixtureRow[] = [
        { source: 'delta', payload: { ...shell, type: 'tool-call-completed',
          toolCall: { type: 'shell', args: { command, workingDirectory: cwd }, result: { status: 'error', error: { message: 'boom' } } } } },
        { source: 'delta', payload: { type: 'tool-call-started', callId: 'short-credential-task', modelCallId: shell.modelCallId,
          toolCall: { type: 'task', args: { description: label, prompt: label } } } },
      ];
      const output = await atCut(compatibility, rows, 'finish', ordered, [secret], { smallBound,
        displayPolicy(text, { field }) { return field === 'tool.error' ? 'ERR ' + text : text; },
      });
      const shellItem = output.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
      assert(shellItem?.type === 'item.completed' && shellItem.payload.itemKind === 'command_execution');
      const child = output.find((event) => event.type === 'collaboration.updated');
      assert(child?.type === 'collaboration.updated');
      assert.equal(shellItem.payload.details?.commandSummary, referenceBounded([command], [secret], { limit: 2_000, trim: true }));
      assert.equal(shellItem.payload.summary, error + '\n' + referenceBounded([cwd], [secret], { limit: remaining }));
      assert.equal(child.payload.node.title, referenceBounded([label], [secret], { limit: 200, trim: true }));
      assert.equal(child.payload.node.objective, referenceBounded([label], [secret], { limit: 4_000, trim: true }));
      assert.equal(output.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
      cases++;
    }
  }
  assert.equal(cases, 40);
});

test('a cut without a native update completes the exact last published fields', async () => {
  let cases = 0;
  for (const value of shortSecrets) for (const planted of [false, true]) for (const extra of [0, 6]) {
    const guard = createCursorCredentialGuard({ kind: 'stored_login', inheritedApiKey: undefined }, {});
    guard.share(`bounded-item-test-${cases}`);
    try {
      const display = createCursorDisplay(guard, {});
      const pub = createCursorPublication({ sessionId: sessionInput.sessionId, turnId: turn.turnId }, display, { bytes: 65_536, items: 8 }, () => {});
      const token = planted ? value : 'Q'.repeat(value.length);
      const raw = (limit: number) => 'x'.repeat(limit - token.length - extra) + token + 'z'.repeat(extra);
      const partial = 'Ordinary ' + value.slice(0, -1);
      const cached = createCursorDisplay(guard, { displayPolicy: (text) => 'Shown ' + text }).memo('short.partial', partial);
      assert.equal(cached?.read({ limit: 200 }), 'Shown ' + partial);
      pub.update('retained', { itemKind: 'command_execution', title: cursorPublishedText(raw(200)),
        summary: cursorPublishedText(raw(2_000)),
        details: { commandSummary: cursorPublishedText(raw(2_000)), workingPath: cursorPublishedText(raw(500)) } });
      pub.update('files', { itemKind: 'file_change', details: { changes: [
        { path: cursorPublishedText('Q ordinary'), changeKind: 'created' },
        { path: cursorPublishedText(raw(500)), changeKind: 'modified' },
      ] } });
      pub.update('ordinary', { itemKind: 'unknown', title: cursorPublishedText(partial) });
      guard.recordLoginKey(value);
      pub.finish(() => 'failed', () => {});
      const completed = [];
      for (let next = await pub.next(); !next.done; next = await pub.next()) {
        if (next.value.kind === 'event' && next.value.event.type === 'item.completed') completed.push(next.value.event.payload);
      }
      const [item, files, ordinary] = completed;
      assert(item?.itemKind === 'command_execution');
      assert.equal(item.title, raw(200));
      assert.equal(item.summary, raw(2_000));
      assert.equal(item.details?.commandSummary, raw(2_000));
      assert.equal(item.details?.workingPath, raw(500));
      assert(files?.itemKind === 'file_change');
      assert.deepEqual(files.details?.changes, [
        { path: 'Q ordinary', changeKind: 'created' }, { path: raw(500), changeKind: 'modified' },
      ]);
      assert.equal(ordinary?.title, partial);
      assert.equal(cached?.read({ limit: 200 }), 'Shown ' + partial);
      cases++;
    } finally { guard.release(); }
  }
  assert.equal(cases, 20);
});

test('settled tool summary parts fit at every bound after a rewritten policy projection', async () => {
  const error = 'ERR boom';
  const window = 2_000 - error.length - 1;
  const path = '/outside/';
  const subject = fakeKey.slice(0, -2);
  const control = 'Q'.repeat(subject.length);
  let cases = 0;
  for (const ordered of [false, true]) for (const smallBound of [false, true]) {
    for (const exit of exits) for (const value of [subject, control]) for (let split = 0; split <= value.length + 1; split++) {
      const workingDirectory = path + 'x'.repeat(window - path.length - split) + value + 'zz';
      const rows: CursorSdkFixtureRow[] = [{ source: 'delta', payload: { ...shell, type: 'tool-call-completed',
        toolCall: { type: 'shell', args: { command: 'printf fixture', workingDirectory },
          result: { status: 'error', error: { message: 'boom' } } },
      } }];
      const seen: string[] = [];
      const output = await atCut(compatibility, rows, exit, ordered, [fakeKey], { smallBound,
        displayPolicy(text, { field }) {
          if (field !== 'tool.error') return text;
          seen.push(text);
          return 'ERR ' + text;
        },
      });
      const item = output.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
      assert(item?.type === 'item.completed');
      assert.equal(item.payload.summary, error + '\n' + referenceBounded([workingDirectory], [fakeKey], { limit: window }),
        JSON.stringify({ ordered, smallBound, exit, split, planted: value === subject }));
      assert.deepEqual(seen, ['boom']);
      cases++;
    }
  }
  assert.equal(cases, 1_536);
});

test('a display-policy projection is an atomic part at standalone and composed bounds', async () => {
  let cases = 0;
  for (const size of [1_999, 2_000, 2_001]) {
    const rows: CursorSdkFixtureRow[] = [{ source: 'delta', payload: { ...shell, type: 'tool-call-completed',
      toolCall: { type: 'shell', args: { command: 'fixture' }, result: { status: 'error', error: { message: 'boom' } } },
    } }];
    const projection = 'z'.repeat(size);
    const output = await atCut(compatibility, rows, 'finish', true, [], {
      displayPolicy(text, { field }) { return field === 'command.command' || field === 'tool.error' ? projection : text; },
    });
    const item = output.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
    assert(item?.type === 'item.completed' && item.payload.itemKind === 'command_execution');
    assert.equal(item.payload.details?.commandSummary, size <= 2_000 ? projection : undefined);
    assert.equal(item.payload.summary, size <= 2_000 ? projection : '');
    cases++;
  }
  for (const size of [199, 200, 201]) {
    const rows: CursorSdkFixtureRow[] = [{ source: 'delta', payload: { ...shell, type: 'tool-call-started',
      toolCall: { type: 'task', args: { description: 'Review', prompt: 'Inspect the fixture' } },
    } }];
    const projection = 'z'.repeat(size);
    const output = await atCut(compatibility, rows, 'finish', true, [], {
      displayPolicy(text, { field }) { return field === 'task.title' ? ` \t${projection}\n ` : text; },
    });
    const first = output.find((event) => event.type === 'collaboration.updated');
    assert.equal(first?.payload.node.title, size <= 200 ? projection : 'Cursor subagent');
    cases++;
  }
  assert.equal(cases, 6);
});

test('D56 redacts native fields and keeps a divergent error summary separate from command output', async () => {
  const ordinary = 'Z'.repeat(fakeKey.length);
  let cases = 0;
  for (const smallBound of [false, true]) for (const ordered of [false, true]) {
    for (const exit of exits) for (const source of [fakeKey, ordinary]) {
      const head = source.slice(0, -1);
      const command = 'curl -H ' + head;
      const error = head + '! authorization failed';
      const rows: CursorSdkFixtureRow[] = [
        { source: 'delta', payload: { ...shell, type: 'tool-call-started', toolCall: { type: 'shell', args: { command } } } },
        delta(head.slice(0, 1)), delta(head.slice(1)),
        { source: 'delta', payload: { ...shell, type: 'tool-call-completed',
          toolCall: { type: 'shell', args: { command }, result: { status: 'error', error: { message: error } } } } },
      ];
      const policyCommands: string[] = [];
      const output = await atCut(compatibility, rows, exit, ordered, [fakeKey], { smallBound,
        displayPolicy(value, { field }) {
          if (field === 'command.command') policyCommands.push(value);
          return value;
        } });
      const expected = referenceFields([
        { value: 0, field: 'standalone field', text: command },
        { value: 0, field: 'delta stream', text: head },
        { value: 0, field: 'separate final field', text: error },
      ], [fakeKey]);
      const done = output.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
      assert(done?.type === 'item.completed' && done.payload.itemKind === 'command_execution');
      assert.equal(done.payload.details?.commandSummary, expected.get('standalone field'));
      assert.deepEqual(policyCommands, [expected.get('standalone field')]);
      assert.equal(done.payload.summary, expected.get('separate final field'));
      assert.equal(output.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join(''), expected.get('delta stream'));
      cases++;
    }
  }
  assert.equal(cases, 48);
});

test('D56 fits the whole settlement without rejudging diverged text at a canonical bound', async () => {
  const head = fakeKey.slice(0, -1);
  // The native values diverge, so ending the field sooner keeps their text ordinary.
  const padding = 'x'.repeat(2_000 - head.length);
  const command = padding + head + '!';
  const title = 'Inspect ' + head + ' ';
  const literal = 'x'.repeat(197) + '[REDACTED]';
  const guarded = 'x'.repeat(197) + fakeKey;
  const rows: CursorSdkFixtureRow[] = [
    { source: 'delta', payload: { ...shell, type: 'tool-call-started', toolCall: { type: 'shell', args: { command } } } },
    { source: 'delta', payload: { type: 'tool-call-started', callId: 'd56-fields-task', modelCallId: shell.modelCallId,
      toolCall: { type: 'task', args: { description: title, prompt: title } } } },
    { source: 'delta', payload: { type: 'tool-call-started', callId: 'literal-placeholder-task', modelCallId: shell.modelCallId,
      toolCall: { type: 'task', args: { description: literal, prompt: literal } } } },
    { source: 'delta', payload: { type: 'tool-call-started', callId: 'guarded-placeholder-task', modelCallId: shell.modelCallId,
      toolCall: { type: 'task', args: { description: guarded, prompt: guarded } } } },
  ];
  let cases = 0;
  for (const smallBound of [false, true]) for (const ordered of [false, true]) {
    for (const secrets of [[], [fakeKey]]) {
      const output = await atCut(compatibility, rows, 'finish', ordered, secrets, { smallBound });
      const opened = output.find((event) => event.type === 'item.started' && event.payload.itemKind === 'command_execution');
      const task = output.find((event) => event.type === 'collaboration.updated');
      assert(opened?.type === 'item.started' && opened.payload.itemKind === 'command_execution');
      assert(task?.type === 'collaboration.updated');
      assert.equal(opened.payload.details?.commandSummary, referenceBounded([command], secrets, { limit: 2_000 }));
      assert.equal(task.payload.node.title, referenceBounded([title], secrets, { limit: 200, trim: true }));
      assert.equal(task.payload.node.objective, referenceBounded([title], secrets, { limit: 4_000, trim: true }));
      const started = output.flatMap((event) => event.type === 'collaboration.updated' && event.payload.node.status === 'running'
        ? [event.payload.node] : []);
      assert.deepEqual(started.map((node) => node.title), [title, literal, guarded]
        .map((value) => referenceBounded([value], secrets, { limit: 200, trim: true })));
      cases++;
    }
  }
  assert.equal(cases, 8);
});
