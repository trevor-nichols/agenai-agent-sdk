// ------------------------------------------------------------------------------------------------
//                credentialInterleavings.test.ts - A credential split across a channel's deltas and snapshots (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { OPENCODE_CREDENTIAL_PLACEHOLDER as PLACEHOLDER } from '../src/node/credentials.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { readOutputs } from './support/differential.js';
import { collectOpenCodeTurn, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { captured, comparePlanted, PLANTED_VALUES, replayRoutes, RUNS, writesOf, type PlantingRun } from './support/plantingReplay.js';
import { openRoute, ROUTES, type PlantingRoute } from './support/plantingRoutes.js';

const ROOT = OPENCODE_TEST_SESSION;
const CHILD = 'ses_interleaved_child001';
type Kind = 'text' | 'reasoning';
/** Where the orders cut the key. */
const [A, B, C] = [5, 17, 29];

function part(sessionID: string, kind: Kind, assistantMessageID: string) {
  const data = { sessionID, assistantMessageID, ordinal: 0 };
  return {
    started: { event: { type: `session.${kind}.started`, data } },
    delta: (delta: string) => ({ event: { type: `session.${kind}.delta`, data: { ...data, delta } } }),
    ended: (text: string) => ({ event: { type: `session.${kind}.ended`, data: { ...data, text } } }),
  } as const;
}

/**
 * OpenCode streams a part's deltas and ends it with its whole text; these orders split the key across both, beside
 * another channel's, and repeat both after the end, as OpenCode never does.
 */
function interleavings(sessionID: string, kind: Kind, value: string): OpenCodeRecordedEvent[] {
  const other: Kind = kind === 'text' ? 'reasoning' : 'text';
  const completed = part(sessionID, kind, 'msg_delta_snapshot');
  const repeated = part(sessionID, kind, 'msg_snapshot_repeated');
  const mine = part(sessionID, kind, 'msg_beside_another');
  const beside = part(sessionID, other, 'msg_beside_another');
  const rewritten = part(sessionID, kind, 'msg_snapshot_rewritten');
  return [
    completed.started, completed.delta(`Use ${value.slice(0, A)}`), completed.ended(`Use ${value} now.`),
    repeated.started, repeated.delta(`Key ${value.slice(0, B)}`), repeated.ended(`Key ${value}`), repeated.delta(value.slice(B)),
    repeated.ended(`Key ${value}`),
    mine.started, beside.started, mine.delta(`Pre ${value.slice(0, A)}`), beside.delta(value.slice(0, C)), mine.delta(value.slice(A, B)),
    beside.ended(`${value} beside`), mine.delta(value.slice(B, C)), mine.ended(`Pre ${value}.`),
    rewritten.started, rewritten.delta(`Draft ${value.slice(0, A)}`), rewritten.delta(`${value.slice(A)} end`), rewritten.ended(`Final ${value} end`),
  ];
}

const CHANNELS: readonly Readonly<{ name: string; session: string; kind: Kind }>[] = [
  { name: 'the turn\'s text', session: ROOT, kind: 'text' },
  { name: 'the turn\'s reasoning', session: ROOT, kind: 'reasoning' },
  { name: 'a subagent\'s text', session: CHILD, kind: 'text' },
  { name: 'a subagent\'s reasoning', session: CHILD, kind: 'reasoning' },
];

function events(channel: (typeof CHANNELS)[number], value: string): readonly OpenCodeRecordedEvent[] {
  const body = interleavings(channel.session, channel.kind, value);
  if (channel.session === ROOT) return openCodeSyntheticTurn(body);
  return openCodeSyntheticTurn([
    { event: { type: 'session.created', data: { sessionID: CHILD, parentID: ROOT, title: 'Check the key' } } },
    { event: { type: 'session.execution.started', data: { sessionID: CHILD } } },
    ...body,
    { event: { type: 'session.execution.succeeded', data: { sessionID: CHILD } } },
  ]);
}

/** Each part's published text, joined, by the session it is attributed to and its stream. */
function texts(outputs: readonly AgentProviderOutput[]): string[] {
  const joined = new Map<string, string>();
  for (const output of outputs) {
    if (output.kind !== 'event' || output.event.type !== 'content.delta') continue;
    const key = `${String(output.event.providerRefs?.conversationId)} ${output.event.payload.streamKind} ${output.event.payload.itemId}`;
    joined.set(key, (joined.get(key) ?? '') + output.event.payload.delta);
  }
  return [...joined].map(([key, text]) => `${key.slice(0, key.lastIndexOf(' '))}: ${text}`).sort();
}

for (const channel of CHANNELS) {
  test(`${channel.name}: a key split across deltas and snapshots, beside another channel's and repeated after the end, publishes `
    + 'the placeholder whole, as an ordinary value publishes it and as no credential configured does, on every route', { timeout: 300_000 }, async () => {
    const published = new Map<PlantingRoute, string[]>();
    const replays = await replayRoutes(async (route: PlantingRoute, run: PlantingRun) => {
      const harness = await openRoute(route, run.key, { events: [events(channel, run.planted)] });
      try {
        const errors: unknown[] = [];
        const session = await captured(errors, () => harness.createSession());
        const turn = session ? await captured(errors, () => collectOpenCodeTurn(session, openCodeTurn('Work'))) : undefined;
        if (run === RUNS.credential) published.set(route, texts(turn?.outputs ?? []));
        return { public: { outputs: readOutputs(turn?.outputs ?? []), errors }, writes: writesOf(harness), roots: harness.roots };
      } finally {
        await harness.dispose();
      }
    });
    const stream = (kind: Kind) => (kind === 'text' ? 'assistant_text' : 'reasoning_summary');
    const own = `${channel.session} ${stream(channel.kind)}`;
    for (const route of ROUTES) {
      assert.deepEqual(published.get(route), [`${own}: Use ${PLACEHOLDER} now.`, `${own}: Key ${PLACEHOLDER}`, `${own}: Pre ${PLACEHOLDER}.`,
        `${channel.session} ${stream(channel.kind === 'text' ? 'reasoning' : 'text')}: ${PLACEHOLDER} beside`, `${own}: Draft ${PLACEHOLDER} end`,
        // OpenCode's ended text rewrote the part: the stream stays as published and the ended text is published whole.
        `${own}: Final ${PLACEHOLDER} end`,
        // The delta repeated after the part's end is output past it, a separate piece (item 4): the key's last
        // characters, more than half of it, replaced (D56 rule (4)); the same end again publishes nothing.
        `${own}: ${PLACEHOLDER}`].sort(), route);
      // The ordinary value's last characters, after the end, stand for the placeholder its piece publishes.
      comparePlanted(`${channel.name}, ${route}`, replays.get(route)!, { splits: [[PLANTED_VALUES.ordinary.slice(B), PLACEHOLDER]] });
    }
  });
}
