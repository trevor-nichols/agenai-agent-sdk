// ------------------------------------------------------------------------------------------------
//                versionTolerance.test.ts - Each classification in OpenCode's event stream, unknown, still publishes all the recording does (D36)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeRecording } from '../src/testing/index.js';
import { facts } from './support/drives.js';
import { EVENT_SOURCES, type EventSource } from './support/eventSources.js';
import { turnSource } from './support/httpSources.js';
import { assertEcho, assertParity, diagnosticPaths, isEcho, runParity, type ParityRun } from './support/parity.js';
import { eventPositions, replaceAtPath, type TrafficPosition } from './support/positions.js';
import { readOpenCodeOpenApi } from './support/schema.js';
import { EVENT_READING as READING, reading } from './support/readings.js';
import { future, FUTURE_FIELD, FUTURE_VALUE, objectsIn, siblingKind, type Json } from './support/tolerance.js';
import type { TransportEdit } from './support/transport.js';

/** Each source driven as its recording's own tests drive it; what the application received, and how each turn and answer ended. */
const source = (entry: EventSource) => {
  const driven = turnSource(entry, false);
  // Keep the interrupt unsettled long enough to replay the active-session response.
  return entry.name === 'nested-subagents-interrupt' ? { ...driven, scenario: { ...driven.scenario, interruptSettleMs: 1_000 } } : driven;
};
const byName = new Map(EVENT_SOURCES.map((entry) => [entry.name, entry]));

const baselines = new Map<string, Promise<ParityRun>>();
const baseline = (entry: EventSource) => baselines.get(entry.name) ?? baselines.set(entry.name, runParity(source(entry))).get(entry.name)!;

const unrecognizedValue = (valuePath: string): Json => ({ reasonCode: 'opencode_value_unrecognized', exitCode: null, signal: null, stderrBytes: 0, valuePath });
const unrecognizedEvent = (eventType: string): Json => ({ reasonCode: 'opencode_event_unrecognized', exitCode: null, signal: null, stderrBytes: 0, eventType });
const sorted = (list: readonly Json[]) => list.map((entry) => JSON.stringify(entry)).sort();

test('two replays of each source publish the same once the exclusions apply, with no diagnostic', { concurrency: 4 }, async (t: TestContext) => {
  await Promise.all(EVENT_SOURCES.map((entry) => t.test(entry.name, async () => {
    const [first, second] = [await baseline(entry), await runParity(source(entry))];
    assertParity(first, second, `${entry.name}, first against second`);
    assertParity(second, first, `${entry.name}, second against first`);
    assert.deepEqual([first.launches, first.streams, first.diagnostics], [1, 1, []]);
  })));
});

const canonical = (value: unknown): string => JSON.stringify(value, (_key, entry: unknown) => (entry !== null && typeof entry === 'object'
  && !Array.isArray(entry) ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => left.localeCompare(right))) : entry));

test('a case whose change never reaches the provider is refused rather than counted', async () => {
  const entry = byName.get('native-turn')!;
  // The edit reports a replacement, but on a copy: the provider receives OpenCode's own bytes.
  await assert.rejects(runParity(source(entry), { event: (event) => replaceAtPath(structuredClone(event.data), 'sessionID', future) }),
    /never reached the wire/u);
});

/** Settlements the scripted server sends as OpenCode applied the provider's own reply, which may differ from the recorded one. */
const ECHOES = new Set(['permission.replied', 'form.replied', 'form.cancelled']);
/** An event with each message id the provider gave a compaction, which OpenCode then uses, read as the recording's own id. */
function ownIdsEchoed(event: Json, original: Json, own: readonly string[]): Json {
  const data = event.data as Record<string, Json> | undefined;
  const recorded = original.data as Record<string, Json> | undefined;
  if (!data || !recorded) return event;
  const fields = ['inboxID', 'inputID', 'userMessageID', 'parentID'].filter((field) => own.includes(String(data[field])) && field in recorded);
  return fields.length === 0 ? event : { ...event, data: { ...data, ...Object.fromEntries(fields.map((field) => [field, recorded[field]!])) } };
}

test('the replay sends each recorded event whole, every envelope member included, so a change to any member reaches the provider',
  { concurrency: 4 }, async (t: TestContext) => {
    await Promise.all(EVENT_SOURCES.map((entry) => t.test(entry.name, async () => {
      const recorded = new Map(entry.events.flatMap(({ event }) => (typeof event.id === 'string' ? [[event.id, event as Json]] : [])));
      const run = await baseline(entry);
      const sent = run.events.filter((event) => recorded.has(String(event.id)));
      assert.ok(sent.length > 0, `${entry.name} sends its recorded events`);
      const partial = sent.filter((event) => {
        const original = recorded.get(String(event.id))!;
        return Object.keys(original).sort().join() !== Object.keys(event).sort().join()
          || (!ECHOES.has(String(event.type)) && canonical(original) !== canonical(ownIdsEchoed(event, original, run.compactionIds)));
      });
      assert.deepEqual(partial.map((event) => `${String(event.type)} ${String(event.id)}`), []);
    })));
  });

/**
 * Every frame, and every object of every event the provider receives, envelope included, carry members OpenCode does not
 * send yet. An object equal to one the provider wrote (a question's answer) is OpenCode's echo of it, compared exactly (D49).
 */
const UNKNOWN_MEMBERS: TransportEdit = {
  frameFields: 'id: opencode-future-id\nevent: opencode.future\nretry: 1000\nopencodeFutureField: future_value\n',
  event(event, written) {
    const own = new Set(objectsIn(written()).map(canonical));
    for (const object of objectsIn(event)) if (!own.has(canonical(object))) object[FUTURE_FIELD] = { future: [FUTURE_VALUE, 1] };
    return [];
  },
};

test('unknown members on every frame and every object of every event are reported without changing publication', { concurrency: 4 },
  async (t: TestContext) => {
    await Promise.all(EVENT_SOURCES.map((entry) => t.test(entry.name, async () => {
      const run = await runParity(source(entry), UNKNOWN_MEMBERS);
      const recorded = await baseline(entry);
      assertParity(recorded, run, entry.name);
      const fields = diagnosticPaths(recorded, run, 'opencode_field_unrecognized');
      assert.ok(fields.includes('server.connected:<root>'), 'the handshake envelope is observed');
      assert.ok(fields.some((path) => path.endsWith(':data')), 'the event payload is observed');
      assert.deepEqual(diagnosticPaths(recorded, run, 'opencode_value_unrecognized'), []);
    })));
  });

// A message's own kind is exempt from parity: the provider cannot know what an unknown kind would have carried.
test('an unknown kind after every event, and one of no known family, is ignored, reported once per kind, and the stream continues',
  { concurrency: 4 }, async (t: TestContext) => {
    await Promise.all(EVENT_SOURCES.map((entry) => t.test(entry.name, async () => {
      const kinds = new Set<string>();
      const after = (event: Json): Json[] => {
        const added = [{ type: siblingKind(String(event.type)), data: structuredClone(event.data) },
          ...(event.type === 'server.connected' ? [{ type: 'opencode.future.kind', data: {} }] : [])];
        for (const entry of added) kinds.add(entry.type);
        return added;
      };
      const run = await runParity(source(entry), { after });
      assertParity(await baseline(entry), run, entry.name);
      assert.deepEqual(sorted(run.diagnostics), sorted([...kinds].map(unrecognizedEvent)));
    })));
  });

// ------------------------------------------------------------------------------------------------
//                Enum And Discriminator Positions
// ------------------------------------------------------------------------------------------------

/** OpenCode's documented classifications in every source's events, and every tag-named field there, found mechanically. */
const DISCOVERED: readonly TrafficPosition[] = eventPositions();

const names = (position: string, key: string) => new RegExp(`^${position.replace(/[.[\]]/gu, '\\$&').replace(/\*/gu, '[^:]+')}$`, 'u').test(key);

interface Case {
  readonly key: string;
  readonly holders: readonly string[];
  readonly unrepresentable?: Readonly<Record<string, string>>;
}

const split = (key: string) => [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)] as const;
const holding = (type: string) => EVENT_SOURCES.filter(({ events }) => events.some(({ event }) => event.type === type)).map(({ name }) => name);

/** OpenCode's tool name, which the provider reads and the recordings hold at no tag: an open vocabulary. */
const READ_ONLY: readonly Case[] = [{ key: 'session.tool.input.started:name', holders: holding('session.tool.input.started'), unrepresentable: {
  exitCode: 'an Agent Protocol dynamic tool call has no exit code (a protocol gap, reported for MS012 Workstream F)',
  workingPath: 'an Agent Protocol dynamic tool call has no working directory (the same gap)',
  durationMs: 'an Agent Protocol dynamic tool call has no duration (the same gap)',
  changeKind: 'an Agent Protocol dynamic tool call has no file list; its action names the first file (the same gap)',
  'changes[1:]': 'every changed file after the first, for the same reason',
} }];

const CASES: readonly Case[] = [...DISCOVERED.map((position) => ({ key: position.key, holders: [...position.holders] })), ...READ_ONLY];

/** Every value the sources hold at a case's position. */
const heldAt = (key: string): unknown[] => {
  const [type, path] = split(key);
  return EVENT_SOURCES.flatMap(({ events }) => events.filter(({ event }) => event.type === type)
    .flatMap(({ event }) => replaceAtPath(structuredClone(event.data), path, (value) => value)));
};

test('the matrix has a case for every discovered position and every position the provider branches on', (t: TestContext) => {
  const keys = new Set(CASES.map((entry) => entry.key));
  assert.deepEqual(DISCOVERED.filter((position) => !keys.has(position.key)).map((position) => position.key), []);
  assert.deepEqual(READING.map(({ vocabulary }) => vocabulary.position).filter((position) => ![...keys].some((key) => names(position, key))), []);
  t.diagnostic(`${DISCOVERED.length} event positions: ${DISCOVERED.filter((position) => position.sources.has('openapi')).length} from OpenAPI, `
    + `${DISCOVERED.filter((position) => position.sources.has('tag')).length} tag-named; ${READ_ONLY.length} read by the provider only`);
});

test('every file status OpenCode documents is held at a case, beside the recorded ones', () => {
  const documented = (readOpenCodeOpenApi().components.schemas['FileDiff.Info']?.properties as Record<string, { enum?: unknown[] }> | undefined)?.status?.enum ?? [];
  const held = new Set(CASES.filter(({ key }) => key.endsWith(':metadata.files[].status')).flatMap(({ key }) => heldAt(key)));
  assert.ok(documented.length > 0, 'OpenCode documents its file statuses');
  assert.deepEqual(documented.filter((status) => !held.has(status)), []);
});

// A slot compared with the recorded replay catches a reading that claims too much only where a recorded value reads otherwise.
test('every position the provider branches on holds values it reads two ways, or the reading it gives an unknown value', () => {
  const thin = READING.flatMap(({ vocabulary }) => {
    const readings = new Set(CASES.filter(({ key }) => names(vocabulary.position, key)).flatMap(({ key }) => heldAt(key))
      .map((value) => reading(vocabulary, value)));
    return readings.size >= 2 || readings.has(reading(vocabulary, FUTURE_VALUE)) ? [] : [`${vocabulary.position}: ${[...readings].join(', ')}`];
  });
  assert.deepEqual(thin, []);
});

test('an unknown value at each classification of every source that holds it publishes everything the source does', { concurrency: 6 },
  async (t: TestContext) => {
    const exercised = new Map<string, number>();
    await Promise.all(CASES.flatMap((entry) => entry.holders.map((name) => t.test(`${entry.key} in ${name}`, async () => {
      const [type, path] = split(entry.key);
      let touched = 0;
      const run = await runParity(source(byName.get(name)!), { event(event) {
        const replaced = event.type === type ? replaceAtPath(event.data, path, future) : [];
        touched += replaced.length;
        return replaced;
      } });
      assert.ok(touched > 0, `${entry.key} reached the provider in ${name}`);
      exercised.set(name, (exercised.get(name) ?? 0) + 1);
      const recorded = await baseline(byName.get(name)!);
      if (isEcho(recorded, run)) assertEcho(recorded, run, `${entry.key} in ${name}`);
      else assertParity(recorded, run, `${entry.key} in ${name}`, entry.unrepresentable ? { unrepresentable: entry.unrepresentable } : {});
      const reported = READING.filter(({ vocabulary, reported: closed }) => closed && names(vocabulary.position, entry.key))
        .map(({ vocabulary }) => vocabulary.position);
      if (entry.key === 'shell.created:info.status' || entry.key === 'shell.exited:status') reported.push(entry.key);
      assert.deepEqual(sorted(run.diagnostics), sorted(reported.map(unrecognizedValue)));
    }))));
    assert.deepEqual(Object.fromEntries(exercised), {
      compaction: 4, 'execution-failures': 3, 'image-and-skill': 8, 'model-variant': 7, 'native-turn': 14,
      'nested-subagents-interrupt': 14, 'plan-agent': 6, 'todos-mcp-question-subagent': 14,
      'native-turn, with every documented file status': 14, 'native-turn, its patch a move': 14,
      'native-turn, its shell command in the background': 14, 'todos-mcp-question-subagent, with todo priorities': 15,
      "native-turn, with OpenCode's notices": 18, 'compaction, reason auto': 4,
      'compaction, reason auto, its start unseen': 3, 'compaction, reason manual, its start unseen': 3,
    });
  });

const approval = (prompt: string) => `approval ${prompt} [once always reject]`;

/** What each recording as OpenCode 2.2.5 sent it shows: its requests, artifacts and how each turn and operation ended. */
const PINNED: Readonly<Record<OpenCodeRecording, readonly string[]>> = {
  compaction: ['context_compaction completed manual', 'operation completed'],
  'execution-failures': ['turn failed', 'turn failed'],
  'image-and-skill': ['turn completed', 'turn completed'],
  'model-variant': ['turn completed', 'turn completed'],
  'native-turn': [approval('OpenCode asks for permission to use shell: ls -la src'), approval('OpenCode asks for permission to use edit: src/math.ts'),
    approval('OpenCode asks for permission to use edit: notes.md'), 'turn completed', 'answer delivered', 'answer delivered', 'answer delivered'],
  'nested-subagents-interrupt': [approval('OpenCode asks for permission to use subagent: general'), approval('OpenCode asks for permission to use subagent: nester'),
    approval('An OpenCode subagent asks for permission to use shell: git status --short'), 'request withdrawn', 'turn canceled', 'answer delivered',
    'answer delivered', 'interrupt completed'],
  'plan-agent': ['artifact OpenCode plan', 'turn completed'],
  'todos-mcp-question-subagent': ['elicitation OpenCode asks a question. [single_select:Color preference]',
    approval('OpenCode asks for permission to use subagent: explore'), 'turn completed', 'answer delivered', 'answer delivered'],
};

test('each recording as OpenCode 2.2.5 sent it shows its requests and outcomes', async () => {
  for (const entry of EVENT_SOURCES.filter(({ derived }) => !derived)) {
    const { published } = await baseline(entry);
    const seen = facts({ outputs: published.values as AgentProviderOutput[], results: [] });
    assert.deepEqual([...seen.requests, ...seen.items.filter((item) => item.startsWith('context_compaction ')), ...published.outcomes],
      PINNED[entry.recording], entry.name);
  }
});
