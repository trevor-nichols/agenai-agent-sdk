// ------------------------------------------------------------------------------------------------
//                toolParity.test.ts - Public parity across Cursor's declared tool variants
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import './support/isolatedHome.mjs';
import { InteractionUpdateSchema, type ToolCall } from '@cursor/sdk';
import { createScriptedCursorSdk, loadCursorFixture, type CursorFixture } from '../src/testing/index.js';
import { collect, events, nativeOptions, open, sessionInput, turn } from './support.js';
import { visit } from './support/wire.js';

const fixture = await loadCursorFixture();
const calls = {
  shell: { type: 'shell', args: { command: 'echo variant', workingDirectory: '/workspace' },
    result: { status: 'success', value: { exitCode: 0, signal: '', stdout: 'variant\n', stderr: '', executionTime: 16 } } },
  edit: { type: 'edit', args: { path: '/workspace/src/edit.ts' }, result: { status: 'success', value: { linesAdded: 2 } } },
  write: { type: 'write', args: { path: '/workspace/src/write.ts', fileText: 'write' },
    result: { status: 'success', value: { path: '/workspace/src/write.ts', linesCreated: 1, fileSize: 5 } } },
  delete: { type: 'delete', args: { path: '/workspace/src/delete.ts' }, result: { status: 'success', value: { fileSize: 1 } } },
  glob: { type: 'glob', args: { globPattern: '*.ts', targetDirectory: 'src' } },
  grep: { type: 'grep', args: { pattern: 'marker', path: 'src/grep' } },
  read: { type: 'read', args: { path: 'src/source.ts' }, result: { status: 'success', value: { content: 'source', totalLines: 1, fileSize: 6 } } },
  ls: { type: 'ls', args: { path: 'src/list' } },
  readLints: { type: 'readLints', args: { paths: ['src/lint.ts'] } },
  mcp: { type: 'mcp', args: { providerIdentifier: 'test-server', toolName: 'lookup', args: {} } },
  generateImage: { type: 'generateImage', args: { description: 'A native image request' } },
  recordScreen: { type: 'recordScreen', args: { mode: 'SAVE_RECORDING' } },
  computerUse: { type: 'computerUse', args: { actions: [] } },
  semSearch: { type: 'semSearch', args: { query: 'A native search query' } },
  createPlan: { type: 'createPlan', args: { plan: '# Native plan\n' } },
  updateTodos: { type: 'updateTodos', args: { todos: [{ content: 'Native to-do', status: 'pending' }] } },
  task: { type: 'task', args: { description: 'Native task title', prompt: 'Native task prompt' },
    result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified', agentId: 'native-child' } } },
} satisfies { [K in ToolCall['type']]: Extract<ToolCall, { type: K }> };

async function replay(call: ToolCall | Readonly<Record<string, unknown>>, start?: Readonly<Record<string, unknown>>) {
  const rows: CursorFixture['rows'] = [...(start ? [{ source: 'delta' as const, payload: {
    type: 'tool-call-started', callId: 'variant', modelCallId: 'tool-model', toolCall: start,
  } }, { source: 'delta' as const, payload: { type: 'text-delta', text: 'Text between tool observations.' } }] : []),
  { source: 'delta', payload: {
    type: 'tool-call-completed', callId: 'variant', modelCallId: 'tool-model', toolCall: call,
  } }];
  const sdk = createScriptedCursorSdk({ ...fixture, rows, recordedStream: false });
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = await collect(session.startTurn(turn).outputs);
    return { output, sequence: events(output).map(({ type }) => type), ingress: sdk.calls.ingress, writes: {
      create: sdk.calls.create.map(nativeOptions), send: sdk.calls.send, effects: sdk.calls.effects,
    } };
  } finally { await registry.dispose(); }
}

function subjects(output: Awaited<ReturnType<typeof collect>>, classification: string, future?: string) {
  const items = new Map<string, number>();
  const values = new Map<string, { sequence: string[]; leaves: string[] }>();
  for (const event of events(output)) {
    const payload = event.payload;
    const id = 'itemId' in payload ? payload.itemId : undefined;
    if (id && !items.has(id)) items.set(id, items.size);
    const subject = id ? `item:${items.get(id)}`
      : event.type === 'collaboration.updated' ? 'collaboration' : event.type === 'turn.plan.updated' ? 'plan' : undefined;
    if (!subject) continue;
    const projection = values.get(subject) ?? { sequence: [], leaves: [] };
    projection.sequence.push(event.type);
    visit(payload, (value, path) => {
      const field = String(path.at(-1));
      if (['itemId', 'itemKind', 'changeKind', 'collaborationId', 'rootCollaborationId', 'createdAt', 'updatedAt', 'terminalAt'].includes(field)) {
        return false;
      }
      if (field === 'title' && event.type !== 'collaboration.updated' && (value === classification || value === future)) return false;
      if (field === 'toolName' && value === classification) return false;
      if (typeof value === 'string' || typeof value === 'number') projection.leaves.push(JSON.stringify(value));
      return false;
    });
    values.set(subject, projection);
  }
  const artifacts = output.flatMap((entry) => entry.kind === 'artifact' && entry.candidate.source.kind === 'bytes'
    ? [Buffer.from(entry.candidate.source.bytes).toString('utf8')] : []);
  for (const projection of values.values()) projection.leaves.sort();
  return { values, artifacts };
}

test('every declared tool retains each subject’s public values when its classification changes', async (t) => {
  const definition = InteractionUpdateSchema.options.find((option) => option.shape.type.value === 'tool-call-completed');
  assert(definition && 'toolCall' in definition.shape);
  const native = definition.shape.toolCall.options.map((tool) => tool.shape.type.value).sort();
  assert.deepEqual(Object.keys(calls).sort(), native);
  let checked = 0;
  for (const kind of ['read' as const, ...native.filter((entry) => entry !== 'read')]) {
    const call = calls[kind];
    const marker = `future_${kind}`;
    const variants: ToolCall[] = [call];
    if ('result' in call) {
      const { result: _result, ...withoutResult } = call;
      variants.push(withoutResult);
    }
    for (const variant of variants) for (const position of ['completion', 'start'] as const) {
      const start = { type: variant.type, args: variant.args };
      const control = await replay(variant, position === 'start' ? start : undefined);
      const mutated = position === 'start' ? await replay(variant, { ...start, type: marker }) : await replay({ ...variant, type: marker });
      assert.notDeepEqual(mutated.ingress, control.ingress);
      assert(visit(mutated.ingress, (value, path) => value === marker && path.at(-1) === 'type').length === 1);
      assert.deepEqual(mutated.sequence, control.sequence, `${kind} ${position} turn order`);
      const expected = subjects(control.output, kind);
      const actual = subjects(mutated.output, kind, marker);
      assert.deepEqual([...actual.values.keys()], [...expected.values.keys()], kind);
      for (const [subject, value] of expected.values) {
        const surviving = actual.values.get(subject)!;
        assert.deepEqual(surviving.sequence, value.sequence, `${kind} ${subject}`);
        const tokens = [...surviving.leaves];
        for (const token of value.leaves) {
          const match = tokens.indexOf(token);
          assert(match >= 0, `${kind} ${subject} lost ${token}`);
          tokens.splice(match, 1);
        }
      }
      assert.deepEqual(actual.artifacts, expected.artifacts, kind);
      assert.deepEqual(mutated.writes, control.writes, kind);
      checked++;
    }
  }
  assert.equal(checked, 46);
  t.diagnostic(`${checked} independently discovered native tool classifications`);
});
