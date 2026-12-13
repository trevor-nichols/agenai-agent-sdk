// ------------------------------------------------------------------------------------------------
//                commandOutput.test.ts - The native command stream and shell lifecycle through the driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { readOpenCodeRecording, type OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_KEY, OPENCODE_TEST_SESSION, runOpenCodeTurn, select } from './support/harness.js';

test('shell and other tool results carry their native text through the display policy once', async () => {
  const recording = readOpenCodeRecording('native-turn');
  const seen: string[] = [];
  const harness = await createOpenCodeHarness({ events: [recording] }, { options: {
    displayPolicy(value, context) {
      if (context.field === 'content.command' || context.field === 'content.tool') {
        seen.push(value);
        return `[${value}]`;
      }
      return value;
    },
  } });
  try {
    const decisions = ['always', 'once', 'reject'];
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Inspect and edit'), (request) => select(request, decisions.shift()!));
    const command = ofType(events, 'item.completed').find((event) => event.payload.itemKind === 'command_execution');
    assert.equal(command?.providerRefs?.itemId, 'call_T5ZZcikJTRHClmR4RJYOcdn9');
    const call = recording.find(({ event }) => event.type === 'session.tool.success' && event.data.id === command?.providerRefs?.itemId);
    const shellText = (call?.event.data.content as [{ text: string }])[0].text;
    assert.equal(shellText.length, 214);
    const content = ofType(events, 'content.delta');
    assert.equal(content.filter(({ payload }) => payload.itemId === command?.payload.itemId && payload.streamKind === 'command_output')
      .map(({ payload }) => payload.delta).join(''), `[${shellText}]`);
    const readText = 'Read file src/math.ts, lines 1-3\n1: export function add(a: number, b: number) {\n2:   return a + b;\n3: }';
    assert.deepEqual(content.filter((event) => event.providerRefs?.itemId === 'call_jS2i9L8ovV0XFxruvAwTlHlR')
      .map(({ payload }) => [payload.streamKind, payload.delta]), [['unknown', `[${readText}]`]]);
    assert.deepEqual(seen.filter((text) => text.includes('total 16') || text.includes('Read file src/math.ts')), [readText, shellText]);
  } finally {
    await harness.dispose();
  }
});

const shellID = 'sh_background_output';
const call = { id: 'call_background_output', assistantMessageID: 'msg_background_output', sessionID: OPENCODE_TEST_SESSION };
const shellStart = { cwd: '/srv/agenai/workspace/bin', command: 'printf status', shell: '/bin/sh', file: '/tmp/background.out',
  id: shellID, status: 'running', metadata: { sessionID: OPENCODE_TEST_SESSION }, time: { started: 1000 } };
const running = '  Command running in the background.\n';

function wire(type: string, data: Readonly<Record<string, unknown>>, created?: number): OpenCodeRecordedEvent {
  return { event: { type, data, ...(created === undefined ? {} : { created }) } };
}

function background(related: readonly OpenCodeRecordedEvent[]) {
  return openCodeSyntheticTurn([
    wire('session.tool.input.started', { ...call, name: 'shell' }),
    wire('session.tool.called', { ...call, input: { command: shellStart.command }, executed: true }),
    wire('shell.created', { info: shellStart }, 1000),
    wire('session.tool.success', { ...call, content: [{ type: 'text', text: running }], executed: true,
      metadata: { status: 'running', shellID } }),
    wire('tui.toast.show', { variant: 'warning', title: 'Checkpoint', message: 'Background result received' }),
    ...related,
    wire('tui.toast.show', { variant: 'warning', title: 'Checkpoint', message: 'Shell update received' }),
  ]);
}

test('a running shell result stays open and publishes its output before shell.exited fails the item with its native details', async () => {
  const harness = await createOpenCodeHarness({ events: [background([wire('shell.exited', { id: shellID, exit: 2, status: 'exited' }, 1050)])] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Run the background command'));
    const shellEvents = events.flatMap<readonly [string, string, unknown?]>((event) => {
      if (event.type === 'runtime.warning') return [[event.type, event.payload.message]];
      if (event.providerRefs?.itemId !== call.id) return [];
      if (event.type === 'content.delta') return [[event.payload.streamKind, event.payload.delta]];
      if ((event.type === 'item.completed' || event.type === 'item.updated') && event.payload.itemKind === 'command_execution') {
        return [[event.type, event.payload.status, event.payload.details]];
      }
      return [];
    });
    assert.deepEqual(shellEvents, [
      ['item.updated', 'in_progress', { commandSummary: 'printf status' }],
      ['command_output', running],
      ['item.updated', 'in_progress', { commandSummary: 'printf status', workingPath: 'bin' }],
      ['runtime.warning', 'Checkpoint: Background result received'],
      ['item.completed', 'failed', { commandSummary: 'printf status', workingPath: 'bin', exitCode: 2, durationMs: 50 }],
      ['runtime.warning', 'Checkpoint: Shell update received'],
    ]);
  } finally {
    await harness.dispose();
  }
});

test('a running shell\'s result OpenCode sends again publishes nothing more, and one that extends it only what it adds, until shell.exited ends the item (item 4, Cursor\'s review 41 A)',
  async () => {
    const result = (text: string) => wire('session.tool.success', { ...call, content: [{ type: 'text', text }], executed: true, metadata: { status: 'running', shellID } });
    const harness = await createOpenCodeHarness({ events: [background([result(running), result(`${running}status: ok\n`),
      wire('shell.exited', { id: shellID, exit: 0, status: 'exited' }, 1050)])] });
    try {
      const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Run the background command'));
      const mine = events.filter((event) => event.providerRefs?.itemId === call.id);
      const output = mine.flatMap((event) => (event.type === 'content.delta' ? [event.payload.delta] : [])).join('');
      assert.deepEqual({ output, completed: mine.filter((event) => event.type === 'item.completed').length }, { output: `${running}status: ok\n`, completed: 1 });
    } finally {
      await harness.dispose();
    }
  });

test('an unknown shell status preserves native exit details and waits for known evidence', async () => {
  const harness = await createOpenCodeHarness({ events: [background([
    wire('shell.exited', { id: shellID, exit: 0, status: 'future_shell_status' }, 1040),
    wire('tui.toast.show', { variant: 'warning', title: 'Checkpoint', message: 'Unknown exit received' }),
    wire('shell.exited', { id: shellID, exit: 0, status: 'exited' }, 1050),
  ])] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Observe the shell updates'));
    const report = events.flatMap<readonly [string, number?, number?]>((event) => {
      if (event.type === 'runtime.warning') return [[event.payload.message]];
      if ((event.type === 'item.completed' || event.type === 'item.updated') && event.payload.itemKind === 'command_execution'
        && event.payload.details?.exitCode !== undefined) return [[event.payload.status, event.payload.details.exitCode, event.payload.details.durationMs]];
      return [];
    });
    assert.deepEqual(report, [
      ['Checkpoint: Background result received'], ['in_progress', 0, 40], ['Checkpoint: Unknown exit received'], ['completed', 0, 50], ['Checkpoint: Shell update received'],
    ]);
  } finally {
    await harness.dispose();
  }
});

test('a key split across a result\'s parts is held across them and replaced whole, before display', async () => {
  const midpoint = Math.floor(OPENCODE_TEST_KEY.length / 2);
  const seen: string[] = [];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    wire('session.tool.input.started', { ...call, name: 'shell' }),
    wire('session.tool.called', { ...call, input: { command: 'printf result' }, executed: true }),
    wire('session.tool.success', { ...call, executed: true, metadata: { status: 'completed', exit: 0 },
      content: [{ type: 'text', text: `start ${OPENCODE_TEST_KEY.slice(0, midpoint)}` },
        { type: 'text', text: `${OPENCODE_TEST_KEY.slice(midpoint)} end\n` }] }),
  ])] }, { options: { displayPolicy(value, context) {
    if (context.field === 'content.command') seen.push(value);
    return value;
  } } });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Print the result'));
    assert.deepEqual(seen, ['start ', '[REDACTED] end\n']);
    assert.deepEqual(ofType(events, 'content.delta').map(({ payload }) => [payload.streamKind, payload.delta]),
      [['command_output', 'start '], ['command_output', '[REDACTED] end\n']]);
  } finally {
    await harness.dispose();
  }
});

test('a native success with no result leaves the tool item unsettled until teardown', async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    wire('session.tool.input.started', { ...call, name: 'shell' }),
    wire('session.tool.called', { ...call, input: { command: 'printf result' }, executed: true }),
    wire('session.tool.success', { ...call, executed: true, metadata: { status: 'completed', exit: 0 } }),
    wire('tui.toast.show', { variant: 'warning', title: 'Checkpoint', message: 'Result missing' }),
  ])] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Print the result'));
    assert.deepEqual(events.flatMap((event) => {
      if (event.type === 'runtime.warning') return [event.payload.message];
      return event.type === 'item.completed' && event.payload.itemKind === 'command_execution' ? [event.payload.status] : [];
    }), ['Checkpoint: Result missing', 'failed']);
  } finally {
    await harness.dispose();
  }
});
