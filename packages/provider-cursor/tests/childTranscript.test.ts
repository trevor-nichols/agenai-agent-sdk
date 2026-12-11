// ------------------------------------------------------------------------------------------------
//                childTranscript.test.ts - Native child step positions and partial coverage
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { InteractionUpdate, NestedTaskUpdate, TaskSuccess } from '@cursor/sdk';
import { createScriptedCursorSdk, type CursorFixture, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { capturedNested, capturedTurn } from '../src/testing/fixtures/liveCursor142.js';
import { collect, events, sessionInput, turn } from './support.js';
import { routes, withCredentialRoute } from './support/credentialRoutes.js';
import { local } from './support/installed.js';
import { recordings } from './support/recordings.js';

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function taskSnapshot(payload: unknown) {
  const row = object(payload);
  const update = object(row.taskUpdate ?? row);
  const call = object(update.toolCall);
  const value = object(object(call.result).value);
  if (update.type !== 'tool-call-completed' || call.type !== 'task' || !Array.isArray(value.conversationSteps)
    || typeof value.agentId !== 'string') return;
  const steps = value.conversationSteps.flatMap((source: unknown, position: number) => {
    const step = object(source);
    return (['thinkingMessage', 'assistantMessage'] as const).flatMap((field) => {
      const text = object(step[field]).text;
      return typeof text === 'string' && text.length ? [{
        stepId: position + 1, text, kind: field === 'thinkingMessage' ? 'reasoning_text' as const : 'assistant_text' as const,
      }] : [];
    });
  });
  return { agentId: value.agentId, steps, conversationSteps: value.conversationSteps as TaskSuccess['conversationSteps'] };
}

function transcript(output: ReturnType<typeof events>, agentId: string) {
  const items = new Map<string, { kind: string; text: string }>();
  const indices = new Map<string, number>();
  for (const event of output) {
    if (event.providerRefs?.conversationId !== agentId) continue;
    if (event.type === 'item.completed') {
      const index = event.providerRefs.itemId?.match(/:(?:native-)?step:(\d+)(?::continuation)?$/u)?.[1];
      if (index) indices.set(event.payload.itemId, Number(index));
    }
    if (event.type !== 'content.delta') continue;
    const { itemId, streamKind, delta } = event.payload;
    if (streamKind !== 'assistant_text' && streamKind !== 'reasoning_text') continue;
    const step = items.get(itemId) ?? { kind: streamKind, text: '' };
    step.text += delta;
    items.set(itemId, step);
  }
  for (const id of items.keys()) assert(indices.has(id), 'each child item carries its native step position');
  return [...items.entries()].sort(([left], [right]) => indices.get(left)! - indices.get(right)!).map(([, step]) => step);
}

const expected = (steps: NonNullable<ReturnType<typeof taskSnapshot>>['steps']) => steps.map(({ kind, text }) => ({ kind, text }));

type Split = {
  readonly label: string;
  readonly key: string;
  readonly agentId: string;
  readonly rows: readonly CursorSdkFixtureRow[];
  readonly native: ReturnType<typeof transcript>;
};

function childSplits(recording: CursorFixture): Split[] {
  const cases: Split[] = [];
  const tasks = recording.rows.flatMap(({ source, payload }) => source === 'delta' ? taskSnapshot(payload) ?? [] : []);
  for (const { agentId, steps, conversationSteps } of tasks) {
    const call = { callId: 'split-position', modelCallId: 'model' };
    const args = { description: 'Inspect', prompt: 'Read', agentId };
    for (const { stepId, text, kind } of steps) for (let split = 0; split <= text.length; split++) {
      for (const ending of ['foreground', 'background', 'noSnapshot'] as const) {
        const childUpdates: NestedTaskUpdate[] = [
          { type: 'step-started', stepId },
          ...(split ? [{ type: kind === 'assistant_text' ? 'text-delta' : 'thinking-delta', text: text.slice(0, split) } as const] : []),
          { type: 'step-completed', stepId, stepDurationMs: 1 },
        ];
        const rows: CursorSdkFixtureRow[] = [
          { source: 'delta', payload: { ...call, type: 'tool-call-started', toolCall: { type: 'task', args } } },
          ...childUpdates.map((taskUpdate) => ({ source: 'delta' as const, payload: { ...call, type: 'tool-call-delta' as const, taskUpdate } })),
          ...(ending === 'noSnapshot' ? [] : [{
            source: 'delta', payload: { ...call, type: 'tool-call-completed', toolCall: { type: 'task', args,
              result: { status: 'success', value: { agentId, isBackground: ending === 'background',
                backgroundReason: ending === 'background' ? 'agentRequest' : 'unspecified', conversationSteps } },
            } },
          } satisfies CursorSdkFixtureRow]),
          // A terminal observation finalizes a background snapshot's still-open steps.
          ...(ending === 'background' ? [{
            source: 'delta', payload: { ...call, type: 'tool-call-completed', toolCall: { type: 'task', args,
              result: { status: 'success', value: { agentId, isBackground: false,
                backgroundReason: 'unspecified', conversationSteps } },
            } },
          } satisfies CursorSdkFixtureRow] : []),
        ];
        cases.push({
          label: `step ${stepId}, split ${split}, ${ending}`,
          key: `${text.charAt(split - 1) || 'C'}::fixture-credential-with-no-native-occurrence`,
          agentId, rows,
          native: ending === 'noSnapshot' ? split ? [{ kind, text: text.slice(0, split) }] : [] : expected(steps),
        });
      }
    }
  }
  return cases;
}

async function replaySplits(recording: CursorFixture, ordered: boolean, splits: readonly Split[],
  check: (split: Split, output: ReturnType<typeof transcript>) => void, key?: string) {
  const fixture = { ...recording, recordedStream: false };
  const sdk = createScriptedCursorSdk({ ...fixture, rows: [] }, { ordered });
  let replay: typeof sdk | undefined;
  await withCredentialRoute('none', {
    ...sdk, Agent: { ...sdk.Agent, create(options) {
      assert(replay);
      return replay.Agent.create(options);
    } },
  }, async ({ instance }) => {
    for (const split of splits) {
      // Registry and display setup are shared only across identical options.
      // A fresh session and SDK run own each transcript and its wire tally.
      replay = createScriptedCursorSdk({ ...fixture, rows: split.rows }, { ordered });
      const session = await instance.adapter.createSession(sessionInput);
      try {
        const output = events(await collect(session.startTurn(turn).outputs));
        assert.deepEqual(replay.calls.wire, split.rows);
        check(split, transcript(output, split.agentId));
      } finally { await session.close({ reason: 'other' }); }
    }
  }, key === undefined ? {} : { extraSecretValues: [key] });
}

const recordingSplits = recordings.map(recording => ({ recording, splits: childSplits(recording) }));

test('child step split census accounts for every captured recording', () => {
  assert.deepEqual(recordingSplits.map(({ splits }) => splits.length), [357, 0, 0, 0, 0, 1572, 0, 0, 0, 0]);
});

for (const { recording, splits } of recordingSplits) {
  if (!splits.length) continue;
  for (const ordered of [false, true]) {
    test(`every character boundary reconciles by native position in ${recording.origin} (ordered=${ordered})`, async () => {
      const baseline = new Map<Split, ReturnType<typeof transcript>>();
      await replaySplits(recording, ordered, splits, (split, output) => {
        assert.deepEqual(output, split.native, split.label);
        baseline.set(split, output);
      });
      for (const [key, guarded] of Map.groupBy(splits, split => split.key)) {
        await replaySplits(recording, ordered, guarded, (split, output) => {
          assert.deepEqual(output, baseline.get(split), split.label);
        }, key);
      }
    });
  }
}

test('the installed SDK reconciles partial reasoning and later text in the unchanged paid turn', async (t) => {
  const app = await local(t, async (send) => {
    for (const row of capturedTurn.rows) if (row.source === 'delta') await send(row.payload);
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  const tasks = capturedTurn.rows.flatMap(({ payload }) => taskSnapshot(payload) ?? []);
  assert.equal(tasks.length, 1);
  assert.deepEqual(transcript(output, tasks[0]!.agentId), expected(tasks[0]!.steps));
});

test('the SDK’s single nested callback publishes the snapshot despite an unknown result status', async (t) => {
  const target = capturedNested.rows[6];
  assert(target?.source === 'delta');
  const snapshot = taskSnapshot(target.payload);
  assert(snapshot);
  for (const mutate of [false, true]) {
    const app = await local(t, async (send) => {
      // Stop at the nested callback. The later parent result contains an
      // independent terminal wire copy and would supply known child evidence.
      for (const [index, row] of capturedNested.rows.slice(0, 7).entries()) {
        if (row.source !== 'delta') continue;
        const update: InteractionUpdate = structuredClone(row.payload);
        if (mutate && index === 6) {
          assert(update.type === 'tool-call-delta' && update.taskUpdate.type === 'tool-call-completed');
          assert(update.taskUpdate.toolCall.type === 'task' && update.taskUpdate.toolCall.result);
          assert(Reflect.set(update.taskUpdate.toolCall.result, 'status', 'future_task_status'));
        }
        await send(update);
      }
    });
    const session = await app.instance.adapter.createSession(app.input);
    const output = events(await collect(session.startTurn(turn).outputs));
    assert.deepEqual(transcript(output, snapshot.agentId), expected(snapshot.steps));
    const statuses: string[] = output.flatMap((event): string[] => event.type === 'collaboration.updated' && event.providerRefs?.conversationId === snapshot.agentId
      ? [event.payload.node.status] : []);
    assert.equal(statuses.at(-1), mutate ? 'running' : 'completed');
  }
});

test('a held ordinary character belongs to its original step across routes and modes', async () => {
  const call = { callId: 'kept-with-step', modelCallId: 'model' };
  const agentId = 'native-held-child';
  const args = { description: 'Inspect', prompt: 'Read', agentId };
  const text = 'See section C';
  const following = 'Details follow.';
  const rows = [
    { source: 'delta', payload: { ...call, type: 'tool-call-started', toolCall: { type: 'task', args } } },
    { source: 'delta', payload: { ...call, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text } } },
    { source: 'delta', payload: { ...call, type: 'tool-call-completed', toolCall: { type: 'task', args,
      result: { status: 'success', value: { agentId, isBackground: false, backgroundReason: 'unspecified',
        conversationSteps: [{ assistantMessage: { text } }, { assistantMessage: { text: following } }],
      } },
    } } },
  ] satisfies CursorSdkFixtureRow[];
  let cases = 0;
  for (const ordered of [false, true]) {
    const sdk = () => createScriptedCursorSdk({ ...capturedTurn, rows, recordedStream: false }, { ordered });
    const run = async ({ instance }: Parameters<Parameters<typeof withCredentialRoute>[2]>[0]) => {
      const session = await instance.adapter.createSession(sessionInput);
      const output = events(await collect(session.startTurn(turn).outputs));
      return {
        steps: transcript(output, agentId),
        progress: output.findLast((event) => event.type === 'collaboration.updated')?.payload.node.progress,
      };
    };
    const baseline = await withCredentialRoute('none', sdk(), run);
    assert.deepEqual(baseline, {
      steps: [{ kind: 'assistant_text', text }, { kind: 'assistant_text', text: following }], progress: text + following,
    });
    for (const route of routes) {
      assert.deepEqual(await withCredentialRoute(route, sdk(), run), baseline, `${route}, ordered=${ordered}`);
      cases++;
    }
  }
  assert.equal(cases, 16);
});
