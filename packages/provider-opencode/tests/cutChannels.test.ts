// ------------------------------------------------------------------------------------------------
//                cutChannels.test.ts - A part's deltas and its ended text, cut at every point: each piece published once (item 4, Cursor's review 40 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { readOpenCodeRecording, type OpenCodeRecordedEvent, type OpenCodeRecording } from '../src/testing/index.js';
import { cutProblems } from './support/cutOracle.js';
import { pooled } from './support/cutPointTests.js';
import { EXITS, runCut } from './support/cutPoints.js';

const PART = /^session\.(text|reasoning)\.(delta|ended)$/u;
const key = (entry: OpenCodeRecordedEvent) => `${entry.event.data.assistantMessageID}|${entry.event.type.split('.')[1]}|${entry.event.data.ordinal ?? 0}`;

/**
 * Each text part's two channels made to disagree as OpenCode's may: its deltas streaming past what it ends the part with
 * (a trailing run its ended text leaves out), its ended text carrying what no delta did, or its ended text rewriting it.
 */
const VARIANTS: Readonly<Record<string, (events: readonly OpenCodeRecordedEvent[]) => OpenCodeRecordedEvent[]>> = {
  'streamed past the ended text': (events) => events.flatMap((entry) => (entry.event.type.endsWith('.ended') && PART.test(entry.event.type)
    ? [{ event: { ...entry.event, type: entry.event.type.replace('.ended', '.delta'), data: { ...entry.event.data, delta: '\n\n', text: undefined } } }, entry]
    : [entry])),
  'ended past the deltas': (events) => {
    const last = new Map(events.flatMap((entry, at) => (entry.event.type.endsWith('.delta') && PART.test(entry.event.type) ? [[key(entry), at] as const] : [])));
    const dropped = new Set(last.values());
    return events.filter((_, at) => !dropped.has(at));
  },
  'ended text rewritten': (events) => events.map((entry) => (entry.event.type.endsWith('.ended') && PART.test(entry.event.type)
    ? { ...entry, event: { ...entry.event, data: { ...entry.event.data, text: `Rewritten: ${String(entry.event.data.text)}` } } } : entry)),
};

for (const name of ['model-variant', 'plan-agent'] as const satisfies readonly OpenCodeRecording[]) {
  for (const [variant, transform] of Object.entries(VARIANTS)) {
    test(`${name}, its parts' ${variant}, cut after each native event by every exit: each piece of OpenCode's text is published once, `
      + 'nothing the deltas carried published again', { timeout: 900_000 }, async () => {
      const events = transform(readOpenCodeRecording(name));
      const cases = events.flatMap((_, cut) => EXITS.map((exit) => ({ cut, exit })));
      const results = await pooled(cases, async ({ cut, exit }) => {
        const run = await runCut(name, events, cut, exit);
        return cutProblems(events, cut, run, `${name} (${variant}) cut after #${cut} (${events[cut]!.event.type}) by ${exit}${run.error ? ` (${run.error})` : ''}`);
      });
      const problems = results.flatMap((result) => result.problems);
      assert.deepEqual(problems.slice(0, 20), [], `${problems.length} problems`);
      assert.ok(results.reduce((total, result) => total + result.facts.channels, 0) > 0, 'channels compared');
    });
  }
}

const RESULT = /^session\.tool\.(?:success|failed)$/u;
/**
 * Each tool result OpenCode sends again, as a reconnecting stream may: a copy at once, or a resend after the next event.
 * Returns the events with, for each, the index of the original event a cut after it is equivalent to.
 */
const RESENDS: Readonly<Record<string, (events: readonly OpenCodeRecordedEvent[]) => Readonly<{ events: OpenCodeRecordedEvent[]; origin: number[] }>>> = {
  'each tool result copied at once': (events) => {
    const out: OpenCodeRecordedEvent[] = [];
    const origin: number[] = [];
    events.forEach((entry, at) => {
      out.push(entry), origin.push(at);
      if (RESULT.test(entry.event.type)) out.push({ event: entry.event }), origin.push(at);
    });
    return { events: out, origin };
  },
  'each tool result resent after the next event': (events) => {
    const out: OpenCodeRecordedEvent[] = [];
    const origin: number[] = [];
    let pending: OpenCodeRecordedEvent | undefined;
    events.forEach((entry, at) => {
      out.push(entry), origin.push(at);
      if (pending) out.push(pending), origin.push(at), pending = undefined;
      if (RESULT.test(entry.event.type)) pending = { event: entry.event };
    });
    if (pending) out.push(pending), origin.push(events.length - 1);
    return { events: out, origin };
  },
  // Review 32 A: every event OpenCode replays under its own native ID, after the next one, is taken once (item 4).
  'each event replayed under its native ID after the next event': (events) => {
    const out: OpenCodeRecordedEvent[] = [];
    const origin: number[] = [];
    let pending: OpenCodeRecordedEvent | undefined;
    events.forEach((entry, at) => {
      out.push(entry), origin.push(at);
      if (pending) out.push(pending), origin.push(at), pending = undefined;
      if (entry.event.id) pending = { event: entry.event };
    });
    return { events: out, origin };
  },
};
/** The variants whose replays could publish text twice: their text and reasoning items are compared too. */
const TEXTS = new Set(['each event replayed under its native ID after the next event']);

/** Each tool item's result text and how often it completed, by OpenCode's call. */
function toolItems(outputs: readonly import('@agen-ai/agent-runtime').AgentProviderOutput[], texts = false): Map<string, string> {
  const items = new Map<string, { text: string; completed: number; kind: string }>();
  for (const output of outputs) {
    if (output.kind !== 'event') continue;
    const payload = output.event.payload as { itemId?: string; itemKind?: string; delta?: string; streamKind?: string };
    // By OpenCode's call (the item's provider reference), which every run names alike.
    const key = output.event.providerRefs?.itemId ?? payload.itemId;
    if (typeof payload.itemId !== 'string' || typeof key !== 'string') continue;
    const item = items.get(key) ?? items.set(key, { text: '', completed: 0, kind: '' }).get(key)!;
    if (payload.itemKind) item.kind = payload.itemKind;
    if (output.event.type === 'item.completed') item.completed += 1;
    // A result's own text; a diff a permission previews races the application's answer, as a subject item does.
    if (output.event.type === 'content.delta' && payload.streamKind !== 'file_change_output') item.text += payload.delta ?? '';
  }
  // A text item's reference is each run's own: text and reasoning items are named by their kind and order instead.
  const order = new Map<string, number>();
  const named = (id: string, kind: string) => (['assistant_message', 'reasoning'].includes(kind)
    ? `${kind} ${order.set(kind, (order.get(kind) ?? 0) + 1).get(kind)}` : id);
  return new Map([...items].filter(([, item]) => !(texts ? ['plan', 'context_compaction'] : ['assistant_message', 'reasoning', 'plan', 'context_compaction']).includes(item.kind))
    // Each run's own workspace, named apart, as the same path.
    .map(([id, item]) => [named(id, item.kind), JSON.stringify([item.text.replace(/agen-ai-opencode-[A-Za-z0-9]+/gu, 'agen-ai-opencode-run'), item.completed])]));
}

for (const [variant, resend] of Object.entries(RESENDS)) {
  test(`native-turn, ${variant}, cut after each native event by a crash or the turn's end: a result OpenCode sends again adds nothing, each tool item's output `
    + 'published once and the item completed once, as without it', { timeout: 900_000 }, async () => {
    const original = readOpenCodeRecording('native-turn');
    const { events, origin } = resend(original);
    // Exits the application makes race its answer to a request against them (a subject item's preview, `cutPointTests.ts`):
    // two runs compare only where OpenCode's own events end the turn.
    const cases = events.flatMap((_, cut) => (['crash', 'turn end'] as const).map((exit) => ({ cut, exit })));
    const baselines = new Map<string, Promise<Map<string, string>>>();
    const baseline = (cut: number, exit: (typeof EXITS)[number]) => baselines.get(`${cut}|${exit}`)
      ?? baselines.set(`${cut}|${exit}`, runCut('native-turn', original, cut, exit).then((run) => toolItems(run.outputs, TEXTS.has(variant)))).get(`${cut}|${exit}`)!;
    const problems = (await pooled(cases, async ({ cut, exit }) => {
      const [got, want] = [toolItems((await runCut('native-turn', events, cut, exit)).outputs, TEXTS.has(variant)), await baseline(origin[cut]!, exit)];
      return JSON.stringify([...got].sort()) === JSON.stringify([...want].sort()) ? [] : [`cut after #${cut} by ${exit}: ${JSON.stringify([...got])} vs ${JSON.stringify([...want])}`];
    })).flat();
    assert.deepEqual(problems.slice(0, 10), [], `${problems.length} problems`);
  });
}
