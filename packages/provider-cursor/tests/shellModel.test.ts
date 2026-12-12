// ------------------------------------------------------------------------------------------------
//                shellModel.test.ts - Generated shell output sequences against a reference model
// ------------------------------------------------------------------------------------------------
// The model follows checklist items 4, 6 and 10 and the rulings on shell output, not the provider's
// state. One native source carries a command's text per channel, chosen by release (README "Shell
// sources"): from 1.5.0 its chunks by call ID, before it the shell callback. Its chunks carry the
// channel's native text, each at its own index, possibly before the start or after a result, and a
// resend after the whole output adds native text past it; on 1.5.0 and later the callback's chunks,
// whose text is drawn from the output itself and the planted value, never publish. Every native
// character publishes once, when it first arrives by a chunk or a result, so what a channel has
// published only ever extends; the first final that contradicts the channel's text publishes whole,
// and every later chunk publishes whole after it. Each diagnostic is checked at the event that makes
// it, items close at the drain, and a planted protected value never shows half or more.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createScriptedCursorSdk, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { collect, events, fakeKey, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';

type Release = '1.5.2' | '1.4.2';
type Copy = { call: string; stdout: string; stderr: string };
type Event =
  | { kind: 'start'; call: string }
  | ({ kind: 'final' } & Copy) | ({ kind: 'mirror' } & Copy) | ({ kind: 'running' } & Copy)
  // `at` is the chunk's index in its channel's native text.
  | { kind: 'chunk'; call: string; channel: string; text: string; at: number }
  | { kind: 'stray'; call: string; channel: string; text: string }
  | { kind: 'assistant'; text: string };

function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const int = (below: number) => Math.floor(next() * below);
  return { int, pick: <T>(values: readonly T[]) => values[int(values.length)]!, chance: (p: number) => next() < p };
}

const split = (rng: ReturnType<typeof random>, text: string) => {
  const out: { text: string; at: number }[] = [];
  for (let at = 0; at < text.length;) { const end = Math.min(text.length, at + 1 + rng.int(9)); out.push({ text: text.slice(at, end), at }); at = end; }
  return out;
};

// One sequence, with `planted` (the key or its ordinary twin) inside one channel's text.
function sequence(seed: number, planted: string) {
  const rng = random(seed);
  const release: Release = rng.chance(0.75) ? '1.5.2' : '1.4.2';
  const callback = release === '1.4.2';
  // The callback names no call, so a release that streams through it runs one command here.
  const names = callback ? ['A'] : ['A', 'B', 'D'].slice(0, 1 + rng.int(3));
  const word = (prefix: string) => prefix + Array.from({ length: rng.int(7) }, () => rng.pick([...'abcdefghij'])).join('');
  const host = rng.chance(0.6) ? { call: rng.pick(names), channel: rng.pick(['stdout', 'stderr']), at: rng.int(6) } : undefined;
  type Lane = Event[] & { behind?: Event[]; final?: string };
  const lanes: Lane[] = [];
  const texts = new Map<string, string>();
  for (const call of names) {
    const channels = ['stdout', 'stderr', ...callback ? [] : Array.from({ length: rng.int(2) }, (_, index) => `future-${index}`)];
    const chunks: Event[] = [];
    const late: Event[] = [];
    for (const channel of channels) {
      const base = word(`${call}${channel[0]}${channel.at(-1)}:`);
      const text = host?.call === call && host.channel === channel ? base.slice(0, host.at) + planted + base.slice(host.at) : base;
      texts.set(`${call}\0${channel}`, text);
      // Output may go on after a result; on 1.5.0 and later some of it arrives after the final.
      const pieces = split(rng, text).map((piece) => ({ kind: 'chunk' as const, call, channel, ...piece }));
      const cut = callback || !rng.chance(0.4) ? pieces.length : rng.int(pieces.length + 1);
      chunks.push(...pieces.slice(0, cut));
      late.push(...pieces.slice(cut));
    }
    const value = (channel: string) => texts.get(`${call}\0${channel}`)!;
    const control: Event[] = [];
    if (rng.chance(0.85) || callback) control.push({ kind: 'start', call });
    if (rng.chance(0.3)) control.push({ kind: 'running', call, stdout: value('stdout').slice(0, rng.int(value('stdout').length + 1)), stderr: '' });
    const shape = rng.pick(['full', 'partial', 'empty', 'contradicting', 'none'] as const);
    if (shape !== 'none') {
      const copy = (channel: string) => shape === 'full' ? value(channel) : shape === 'partial' ? value(channel).slice(0, rng.int(value(channel).length + 1)) : '';
      const first = { call, stdout: shape === 'contradicting' ? `Z${word('z')}${rng.pick(['R', 'l', ':'])}` : copy('stdout'), stderr: copy('stderr') };
      control.push({ kind: 'final', ...first });
      // Cursor's mirror of a result usually repeats it, and here sometimes differs from it.
      if (rng.chance(0.7)) control.push({ kind: 'mirror', ...rng.chance(0.7) ? first : { call, stdout: rng.pick([value('stdout'), '', `Y${word('y')}`]), stderr: first.stderr } });
    }
    // Output after the final, and a resend after the whole output: Cursor's resend repeats the whole
    // output; here also one of its chunks, or the output from a chunk's start on (review 43 B).
    const starts = chunks.flatMap((event) => event.kind === 'chunk' && event.channel === 'stdout' ? [event.at] : []);
    const resend = rng.pick(['whole', 'chunk', 'from a chunk'] as const);
    const from = starts.length ? rng.pick(starts) : 0;
    const resent = resend === 'whole' || !starts.length ? value('stdout')
      : resend === 'chunk' ? chunks.flatMap((event) => event.kind === 'chunk' && event.channel === 'stdout' && event.at === from ? [event.text] : [])[0]!
        : value('stdout').slice(from);
    const after: Lane = callback ? [] : [...late, ...rng.chance(0.25)
      ? [{ kind: 'chunk' as const, call, channel: 'stdout', text: resent, at: value('stdout').length }] : []];
    // A channel's source carries its bytes in order, so output after the final follows the rest.
    after.behind = chunks;
    after.final = call;
    lanes.push(chunks, control, after);
    // Strays on releases that never publish the callback: pieces of this output and of the planted value.
    if (!callback) for (let count = rng.int(4); count > 0; count--) {
      const source = rng.chance(0.5) ? planted : value(rng.pick(['stdout', 'stderr']));
      const from = rng.int(source.length);
      lanes.push([{ kind: 'stray', call, channel: rng.pick(['stdout', 'stderr']), text: source.slice(from, from + 1 + rng.int(12)) }]);
    }
  }
  lanes.push(Array.from({ length: rng.int(4) }, (_, index) => ({ kind: 'assistant' as const, text: `say${index};` })));
  // Arrival keeps each lane's order. A callback chunk comes after its command's start and before its
  // final; output after the final waits for the final, and nothing waits on a stray.
  const order: Event[] = [];
  const started = new Set<string>(), finished = new Set<string>();
  while (lanes.some((lane) => lane.length)) {
    const ready = lanes.filter((lane) => {
      const head = lane[0];
      if (!head) return false;
      if (lane.final !== undefined) return finished.has(lane.final) && !lane.behind?.length;
      if (head.kind === 'chunk' && callback) return started.has(head.call) && !finished.has(head.call);
      if (head.kind === 'final' && callback) return !lanes.some((other) => other[0]?.kind === 'chunk' && other[0].call === head.call);
      if (head.kind === 'mirror') return finished.has(head.call);
      return true;
    });
    if (!ready.length) break;
    const event = rng.pick(ready).shift()!;
    if (event.kind === 'start') started.add(event.call);
    if (event.kind === 'final') finished.add(event.call);
    order.push(event);
  }
  // A turn may end at any point, a late view after a contradicting copy included: D56 replaces a
  // middle run its cut leaves.
  return { release, events: rng.chance(0.3) ? order.slice(0, rng.int(order.length + 1)) : order, texts };
}

// The reference model, from items 4 and 10: what each call publishes in arrival order, and each
// shell diagnostic with the index of the event that makes it. Each channel's published text only
// ever extends: a chunk, at its index in the channel's native text, publishes what lies past it, and
// a result that extends it publishes the rest. A first final that does not agree with it, or a chunk
// whose bytes differ from it at the chunk's index, means the two no longer correspond: the final
// publishes whole, and so does every chunk from then on, so nothing is lost.
function expected({ release, events: sequenceEvents }: Pick<ReturnType<typeof sequence>, 'release' | 'events'>) {
  const published = new Map<string, string>();
  const contradicted = new Set<string>();
  const finalCopies = new Set<string>();
  const finals = new Set<string>();
  const publications: [string, string][] = [];
  const diagnostics: [number, string][] = [];
  const once = (index: number, code: string) => { if (!diagnostics.some(([, seen]) => seen === code)) diagnostics.push([index, code]); };
  sequenceEvents.forEach((event, index) => {
    if (event.kind === 'assistant') { publications.push(['assistant', event.text]); return; }
    // The unchosen source publishes nothing.
    if (event.kind === 'stray') { once(index, 'cursor_shell_callback_unchosen'); return; }
    if (event.kind === 'start') return;
    if (event.kind === 'chunk') {
      const key = `${event.call}\0${event.channel}`;
      if (event.channel.startsWith('future')) once(index, 'cursor_shell_field_unknown');
      if (finals.has(event.call)) once(index, 'cursor_shell_delta_late');
      const text = published.get(key) ?? '';
      const held = text.slice(event.at, event.at + event.text.length);
      if (!event.text.startsWith(held)) contradicted.add(key);
      if (contradicted.has(key)) {
        once(index, 'cursor_shell_delta_diverged');
        published.set(key, text + event.text);
        publications.push([event.call, event.text]);
        return;
      }
      const fresh = event.text.slice(held.length);
      published.set(key, text + fresh);
      if (fresh) publications.push([event.call, fresh]);
      return;
    }
    const final = event.kind !== 'running';
    if (final) finals.add(event.call);
    for (const channel of ['stdout', 'stderr'] as const) {
      const key = `${event.call}\0${channel}`;
      const copy = event[channel];
      const text = published.get(key) ?? '';
      const standing = finalCopies.has(key);
      if (final) finalCopies.add(key);
      if (copy.startsWith(text)) {
        if (copy.length > text.length) publications.push([event.call, copy.slice(text.length)]);
        published.set(key, copy);
      } else if (!text.startsWith(copy) && final && !standing) {
        contradicted.add(key);
        published.set(key, copy);
        publications.push([event.call, copy]);
      }
    }
  });
  return { release, publications, diagnostics };
}

const args = { command: 'printf fixture' };
function rows(release: Release, sequenceEvents: readonly Event[]): CursorSdkFixtureRow[] {
  return sequenceEvents.map((event) => {
    const result = (copy: Copy) => ({ status: 'success', value: { exitCode: 0, stdout: copy.stdout, stderr: copy.stderr, executionTime: 1, signal: '' } });
    if (event.kind === 'mirror') return { source: 'message', payload: { type: 'tool_call', agent_id: compatibility.agentId,
      run_id: compatibility.result.id, call_id: event.call, name: 'shell', status: 'completed', args, result: result(event) } } as CursorSdkFixtureRow;
    const tool = (type: string, copy: Copy) => ({ type, callId: copy.call, modelCallId: 'model', toolCall: { type: 'shell', args, result: result(copy) } });
    const payload = event.kind === 'assistant' ? { type: 'text-delta', text: event.text }
      : event.kind === 'start' ? { type: 'tool-call-started', callId: event.call, modelCallId: 'model', toolCall: { type: 'shell', args } }
        : event.kind === 'final' ? tool('tool-call-completed', event) : event.kind === 'running' ? tool('partial-tool-call', event)
          : event.kind === 'stray' || release === '1.4.2' ? { type: 'shell-output-delta', event: { case: event.channel, value: { data: event.text } } }
            : { type: 'shell-tool-call-delta', callId: event.call, modelCallId: 'model', stream: event.channel, content: event.text };
    return { source: 'delta', payload } as CursorSdkFixtureRow;
  });
}

const shellCodes = /^cursor_shell_(delta_|field_unknown|callback_)/u;
async function published(release: Release, sequenceEvents: readonly Event[]) {
  // The scripted run waits for each update's handling before it delivers the next, so the row it
  // last delivered is the event that made a diagnostic.
  const diagnostics: [number, string][] = [];
  const sdk = createScriptedCursorSdk({ ...compatibility, version: release, rows: rows(release, sequenceEvents), recordedStream: true });
  const { registry, instance } = await open({ settingSources: [], sdk: async () => sdk,
    onDiagnostic({ reasonCode }) { if (shellCodes.test(reasonCode)) diagnostics.push([sdk.calls.wire.length - 1, reasonCode]); } });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    const calls = new Map<string, string>();
    const publications: [string, string][] = [];
    const items = new Map<string, string>();
    const lastOutput = new Map<string, number>();
    let lastAssistant = -1;
    const closed: [number, string, string][] = [];
    for (const [index, event] of output.entries()) {
      if (event.type === 'item.started') calls.set(event.payload.itemId, String(event.providerRefs?.itemId));
      if (event.type === 'item.completed' && event.payload.itemKind === 'command_execution') {
        closed.push([index, calls.get(event.payload.itemId)!, event.payload.status]);
      }
      if (event.type !== 'content.delta') continue;
      if (event.payload.streamKind === 'command_output') {
        const call = calls.get(event.payload.itemId)!;
        lastOutput.set(call, index);
        publications.push([call, event.payload.delta]);
        items.set(call, (items.get(call) ?? '') + event.payload.delta);
      }
      if (event.payload.streamKind === 'assistant_text') { lastAssistant = index; publications.push(['assistant', event.payload.delta]); }
    }
    // Root commands close at the drain, after the run's assistant text and their own output; a
    // missing result never establishes success.
    const finished = new Set(sequenceEvents.flatMap((event) => event.kind === 'final' || event.kind === 'mirror' ? [event.call] : []));
    for (const [index, call, status] of closed) {
      assert(index > lastAssistant && index > (lastOutput.get(call) ?? -1), `${call} closes at the drain`);
      assert.equal(status, finished.has(call) ? 'completed' : 'failed', `${call} status`);
    }
    assert.equal(output.at(-1)?.type, 'turn.completed');
    return { publications, items, diagnostics };
  } finally { await registry.dispose(); }
}

// D56 lets at most a run shorter than half of a protected value show at a view's boundary.
const half = Math.ceil(fakeKey.length / 2);
const runs = Array.from({ length: fakeKey.length - half + 1 }, (_, from) => fakeKey.slice(from, from + half));
const exposed = (text: string) => runs.find((run) => text.includes(run));

test('shell output follows its release\'s one source in order, and a planted key never shows', async () => {
  const twin = 'Q'.repeat(fakeKey.length);
  const shapes = { callback: 0, several: 0, early: 0, late: 0, unfamiliar: 0, running: 0, mirror: 0, differing: 0,
    contradicting: 0, after: 0, stray: 0, collision: 0, planted: 0, cut: 0 };
  for (let seed = 1; seed <= 800; seed++) {
    const ordinary = sequence(seed, twin);
    const { events: list } = ordinary;
    const kinds = list.map((event) => event.kind);
    if (ordinary.release === '1.4.2') shapes.callback++;
    if (new Set(list.flatMap((event) => 'call' in event ? [event.call] : [])).size > 1) shapes.several++;
    for (const kind of ['running', 'mirror', 'stray'] as const) if (kinds.includes(kind)) shapes[kind]++;
    const firsts = new Map<string, Event>();
    for (const event of list) if (event.kind === 'final' && !firsts.has(event.call)) firsts.set(event.call, event);
    if (list.some((event) => event.kind === 'mirror' && JSON.stringify({ ...event, kind: 'final' }) !== JSON.stringify(firsts.get(event.call)))) shapes.differing++;
    if (list.some((event) => event.kind === 'final' && event.stdout.startsWith('Z'))) shapes.contradicting++;
    if (list.some((event, index) => event.kind === 'chunk' && list.slice(0, index).some((prior) => prior.kind === 'final' && prior.call === event.call))) shapes.late++;
    if (list.some((event, index) => event.kind === 'chunk' && list.slice(0, index).some((prior) => prior.kind === 'final' && prior.call === event.call && prior.stdout.startsWith('Z')))) shapes.after++;
    if (list.some((event, index) => event.kind === 'chunk' && !list.slice(0, index).some((prior) => prior.kind === 'start' && prior.call === event.call))) shapes.early++;
    const chunks = list.flatMap((event) => event.kind === 'chunk' ? [event] : []);
    if (chunks.some((event) => event.channel.startsWith('future'))) shapes.unfamiliar++;
    if (list.some((event) => event.kind === 'stray' && chunks.some((other) => other.text.includes(event.text)))) shapes.collision++;
    if (!kinds.includes('final')) shapes.cut++;
    const want = expected(ordinary);
    const got = await published(ordinary.release, list);
    assert.deepEqual({ release: ordinary.release, publications: got.publications, diagnostics: got.diagnostics }, want, `seed ${seed}: ${JSON.stringify(list)}`);
    const secret = sequence(seed, fakeKey);
    if (![...secret.texts.values()].some((text) => text.includes(fakeKey))) continue;
    shapes.planted++;
    const guarded = await published(secret.release, secret.events);
    for (const [call, text] of [...guarded.publications, ...guarded.items]) {
      assert.equal(exposed(text), undefined, `seed ${seed}: ${call} shows part of the key in ${JSON.stringify(text)}`);
    }
    assert.deepEqual(guarded.diagnostics, expected(secret).diagnostics, `seed ${seed}: diagnostics`);
  }
  for (const [shape, count] of Object.entries(shapes)) assert(count >= 30, `${shape}: ${count}`);
});

// Review 42 B's plans put a piece of the output only in the callback. From 1.5.0 the callback is
// never published, whatever its text, so these publish the chunks by call ID and report the
// callback as unchosen, never as text that diverged. The key plan runs on its ordinary twin.
test('from 1.5.0 the callback is unchosen in review 42 B\'s collision plans', async () => {
  for (const pieces of [['out QQQQQ', 'Q', 'QQQQQQQQQQQQQQQQQQQQQQQQQQ end\n'], ['hello wor', 'l', 'd\n']] as const) {
    const plan: Event[] = [{ kind: 'start', call: 'A' }, { kind: 'chunk', call: 'A', channel: 'stdout', text: pieces[0], at: 0 },
      { kind: 'stray', call: 'A', channel: 'stdout', text: pieces[1] }, { kind: 'chunk', call: 'A', channel: 'stdout', text: pieces[2], at: pieces[0].length }];
    const got = await published('1.5.2', plan);
    assert.deepEqual({ release: '1.5.2', publications: got.publications, diagnostics: got.diagnostics },
      expected({ release: '1.5.2', events: plan }));
  }
});
