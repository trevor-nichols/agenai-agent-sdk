// ------------------------------------------------------------------------------------------------
//                cutPoints.test.ts - Every recording cut after every native event, by every exit (checklist 4)
// ------------------------------------------------------------------------------------------------
// Each recorded turn is cut after each SDK message or callback and ended by a crash,
// a close, an interrupt or Claude's own result. Whatever the exit: the text published per channel is the
// native text received up to the cut, each tool item keeps every detail received by then (its result's
// details when the result arrived, its started details otherwise), no item stays open, an item without a
// result is never completed, and the turn ends with the exit's outcome. A sentinel notice marks the cut,
// so a close or an interrupt acts only once every earlier frame has been published. A paused close acts
// while those frames are still unread instead: with an output capacity of one, the reader pauses once the
// turn's last prompt before the cut is answered and its steering before the cut has been sent (or at
// turn.started), the session closes, and the reader then drains, so every frame Claude Code wrote up to
// the cut is published by the close itself.

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { listClaudeCodeFixtures, loadClaudeCodeFixture, type ClaudeCodeFixtureEvent, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { pool } from './support/credentialRuns.js';
import { nativeTexts, publishedTexts } from './support/cutText.js';
import { replayProgram } from './support/program.js';
import type { RecordedEvent } from './support/recordings.js';
import type { DriveActions } from './support/drive.js';
import { firedTimers, REPLAY_BOUND_MS, REPLAY_DEADLINE_MS, REPLAY_SUITE_MS, replayFixture, timerFailures } from './support/replay.js';

type Native = RecordedEvent;
type Exit = 'crash' | 'close' | 'close-paused' | 'interrupt' | 'end';
type Turn = { readonly ordinal: number; readonly from: number; readonly push: number; readonly result: number; readonly cuts: number[] };
const EXITS: readonly Exit[] = ['crash', 'close', 'close-paused', 'interrupt', 'end'];
const PROMPTS = new Set(['can_use_tool', 'elicitation', 'user_dialog']);
/** How long a paused close leaves Claude Code's frames unread before closing. */
const PAUSE_MS = 200;
const NATIVE = new Set(['message', 'can_use_tool', 'elicitation', 'user_dialog', 'can_use_tool_abort']);
const SENTINEL = 'cut-point sentinel';

/** Native cuts per turn, including its native result if present. */
const CUT_POINTS: Readonly<Record<string, readonly number[]>> = {
  'bad-cwd': [], 'compact-resume-fork-compact': [13, 13], 'compact-resume-fork-fork': [14], 'compact-resume-fork-resume': [14],
  'compact-resume-fork': [14], config: [12], crash: [11], 'image-turn': [19], interrupt: [23, 13], 'invalid-key': [8], mcp: [80],
  'native-turn': [240], 'owner-executable': [31], 'plan-mode': [149], questions: [72], steering: [27, 44], 'structured-output': [36],
  subagents: [126, 14], 'user-dialog': [16], web: [104],
};

const isPush = (event: Native) => event.kind === 'client' && event.action === 'push_user';

function recordedTurns(events: readonly Native[]): Turn[] {
  const turns: Turn[] = [];
  let from = 0;
  for (let push = events.findIndex(isPush); push >= 0;) {
    const uuid = events[push]!.message.uuid;
    const result = events.findIndex(({ kind, message }, index) => index > push && kind === 'message' && message.type === 'result'
      && (message.user_message_uuids ?? [message.user_message_uuid]).includes(uuid));
    const cuts = events.flatMap((event, index) => index > push && (result < 0 || index <= result) && NATIVE.has(event.kind) ? [index] : []);
    turns.push({ ordinal: turns.length + 1, from, push, result, cuts });
    if (result < 0) break;
    from = result + 1;
    push = events.findIndex((event, index) => index >= from && isPush(event));
  }
  return turns;
}

/** The prefix through the cut, followed by the selected settlement. An observed result is authoritative. */
function cutRecording(fixture: ClaudeCodeSdkFixture, turn: Turn, cut: number, exit: Exit): ClaudeCodeSdkFixture {
  const events = fixture.events as readonly Native[];
  const session = events.find((event) => event.kind === 'message' && event.message.subtype === 'init')?.message.session_id;
  const sentinel = { kind: 'message', message: { type: 'system', subtype: 'informational', content: SENTINEL, level: 'info',
    uuid: '00000000-0000-4000-8000-00000000cccc', session_id: session } };
  const result = turn.result < 0
    ? { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', session_id: session,
      user_message_uuids: [events[turn.push]!.message.uuid] }
    : structuredClone(events[turn.result]!.message);
  if (exit === 'interrupt') Object.assign(result, { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' });
  const final = { kind: 'message', message: result };
  const interrupted = events.slice(turn.push, cut + 1).some((event) => event.kind === 'client' && String(event.action).startsWith('interrupt'));
  const tail: ClaudeCodeFixtureEvent[] = exit === 'crash' ? [{ kind: 'error', name: 'Error', message: 'Claude Code process terminated by signal SIGKILL' }]
    : exit === 'close' || exit === 'close-paused' ? [sentinel, { kind: 'client', action: 'close' }]
      : cut === turn.result ? []
        : exit === 'interrupt' ? [sentinel, ...(interrupted ? [] : [{ kind: 'client', action: 'interrupt' }]), final] : [final];
  return { ...fixture, events: [...fixture.events.slice(0, cut + 1), ...tail, { kind: 'end' }] };
}

const eventsOf = (outputs: readonly AgentProviderOutput[]) => outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
const itemSnapshots = (events: readonly AgentEvent[]) => {
  const items = new Map<string, { started?: Native; terminal?: Native; states: Native[] }>();
  for (const event of events) {
    if (!event.type.startsWith('item.')) continue;
    const payload = event.payload as Native;
    const entry = items.get(payload.itemId) ?? { states: [] };
    if (event.type === 'item.started') entry.started = payload;
    // Each state the item showed before its end: its start, and its input as Claude streamed it.
    if (event.type === 'item.started' || event.type === 'item.updated') entry.states.push(payload);
    if (event.type === 'item.completed') entry.terminal = payload;
    items.set(payload.itemId, entry);
  }
  return items;
};

const RECORDINGS = listClaudeCodeFixtures().map((name) => [name, loadClaudeCodeFixture(name)] as const);
const turnEvents = (events: readonly AgentEvent[], ordinal: number) =>
  events.filter((event) => 'turnId' in event && event.turnId === `replay-${ordinal}`);
const turnOutcome = (events: readonly AgentEvent[]) => events.findLast((event) => event.type === 'turn.completed')?.payload.outcome;

test('every recording has its cuts counted per turn', () => {
  assert.deepEqual(Object.fromEntries(RECORDINGS.map(([name, fixture]) => [name, recordedTurns(fixture.events as readonly Native[])
    .map((turn) => turn.cuts.length)])), CUT_POINTS);
});

for (const [name, fixture] of RECORDINGS) {
  const events = fixture.events as readonly Native[];
  const turns = recordedTurns(events);
  if (turns.length === 0) continue;
  test(`${name}: cut after every native event and ended by every exit, it publishes all it received and closes every item`, { timeout: REPLAY_SUITE_MS }, async () => {
    const full = await replayFixture(fixture, {}, { program: replayProgram(fixture), direct: true });
    assert.deepEqual(firedTimers(full), []);
    const baseline = eventsOf(full.outputs);
    const failures: string[] = [];
    const jobs = turns.flatMap((turn) => {
      const original = turnEvents(baseline, turn.ordinal);
      const snapshots = itemSnapshots(original);
      return turn.cuts.flatMap((cut) => EXITS.map((exit) => async () => {
        const label = `${name} turn ${turn.ordinal} cut after event ${cut} by ${exit}`;
        const program = replayProgram({ ...fixture, events: fixture.events.slice(0, cut + 1) });
        const prompts = events.slice(turn.push + 1, cut + 1).filter((event) => PROMPTS.has(event.kind)).length;
        const steers = events.slice(turn.push + 1, cut + 1).filter(isPush).length;
        let opened = 0;
        let paused = false;
        let delivered = false;
        let actions: DriveActions | undefined;
        // A replay that never returns is a failure, even if the provider's close also stalls; the bound's timer holds the process open.
        let bound: ReturnType<typeof setTimeout> | undefined;
        const run = await Promise.race([replayFixture(cutRecording(fixture, turn, cut, exit), {
          limits: { interruptGraceMs: 300, ...(exit === 'close-paused' ? { outputCapacity: 1 } : {}) },
        }, {
          program, direct: true,
          turnActions: (driven, ordinal) => { if (ordinal === turn.ordinal) actions = driven; },
          // A close cut closes as the SDK hands the provider the cut's own event, before any of it can have been published.
          onDelivered: (index) => {
            if (index !== cut) return;
            delivered = true;
            if (exit === 'close') actions?.close();
          },
          react: async (output, driven) => {
            if (output.kind !== 'event') return;
            const { event } = output;
            if (exit === 'close-paused') {
              if (event.turnId !== `replay-${turn.ordinal}` || paused) return;
              if (event.type === 'request.opened') opened += 1;
              const last = event.type === 'turn.completed' || (event.type === 'runtime.warning' && event.payload.message === SENTINEL);
              if (!delivered || opened < prompts) {
                if (!last) return;
                failures.push(`${label}: the reader was not paused before the prefix drained`);
              }
              paused = true;
              // Steering is sent once its prompt is answered, whatever the reader does. Were it never sent, the drive deadline,
              // which started before this wait, fires first and is reported as a timer.
              for (let waited = 0; driven.steered() < steers && waited < REPLAY_DEADLINE_MS; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
              await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
              driven.close();
              return;
            }
            const atCut = cut === turn.result
              ? event.type === 'turn.completed' && event.turnId === `replay-${turn.ordinal}`
              : event.type === 'runtime.warning' && event.payload.message === SENTINEL;
            if (atCut && exit === 'interrupt') driven.interrupt();
          },
        }), new Promise<undefined>((resolve) => { bound = setTimeout(resolve, REPLAY_BOUND_MS, undefined); })]).finally(() => clearTimeout(bound));
        if (!run) { failures.push(`${label}: the replay did not finish within ${REPLAY_BOUND_MS} ms`); return; }
        const timers = timerFailures(label, { cut: run });
        if (timers.length > 0) { failures.push(...timers); return; }
        const allOutputs = eventsOf(run.outputs);
        const published = turnEvents(allOutputs, turn.ordinal);
        if (!run.delivered.has(cut)) failures.push(`${label}: the scripted SDK did not reach the cut`);
        const completed = allOutputs.filter((event) => event.type === 'turn.completed').map((event) => event.turnId);
        if (completed.length !== turn.ordinal || completed.some((id, index) => id !== `replay-${index + 1}`)) {
          failures.push(`${label}: wrong turns settled: ${completed.join(', ')}`);
        }
        const prefix = events.slice(turn.from, cut + 1);
        const expected = nativeTexts(events.slice(0, cut + 1), turn.from);
        const actual = publishedTexts(published);
        for (const channel of Object.keys(expected.text) as (keyof typeof expected.text)[]) {
          if (actual.text[channel] === expected.text[channel]) continue;
          let offset = 0;
          while (expected.text[channel][offset] === actual.text[channel][offset]) offset += 1;
          failures.push(`${label}: ${channel} differs at ${offset}, published ${actual.text[channel].length} vs native ${expected.text[channel].length} characters`);
        }
        if (JSON.stringify(actual.summaries) !== JSON.stringify(expected.summaries)) failures.push(`${label}: final text differs`);
        const outcome = turnOutcome(published);
        const wanted = cut === turn.result ? turnOutcome(original)
          : exit === 'crash' ? 'failed' : exit !== 'end' ? 'canceled' : turn.result < 0 ? 'completed' : turnOutcome(original);
        if (!outcome || outcome !== wanted) failures.push(`${label}: turn outcome ${outcome} instead of ${wanted}`);
        const results = new Set(prefix.flatMap((event) => {
          const content = event.message?.type === 'user' && event.kind === 'message' ? event.message.message?.content : undefined;
          return (Array.isArray(content) ? content as Native[] : []).filter((part) => part.type === 'tool_result').map((part) => `claude-tool:${part.tool_use_id}`);
        }));
        // A tool call whose whole input arrived (its assistant frame) by the cut; one cut before it is on its item with the input streamed.
        const whole = new Set(prefix.flatMap((event) => {
          const content = event.message?.type === 'assistant' && event.kind === 'message' ? event.message.message?.content : undefined;
          return (Array.isArray(content) ? content as Native[] : []).filter((part) => part.type === 'tool_use').map((part) => `claude-tool:${part.id}`);
        }));
        for (const [itemId, item] of itemSnapshots(published)) {
          if (!item.terminal) { failures.push(`${label}: ${itemId} stays open`); continue; }
          if (!itemId.startsWith('claude-tool:')) continue;
          const reference = snapshots.get(itemId);
          const reported = results.has(itemId.split(':result:')[0]!);
          const details = JSON.stringify(item.terminal.details);
          // Reported: its result's details. Its whole input received: the last state it showed before its result. Otherwise a state its
          // input showed as Claude streamed it.
          const wanted = reported ? [reference?.terminal] : whole.has(itemId) ? [reference?.states.at(-1)] : reference?.states ?? [];
          if (!wanted.some((state) => JSON.stringify(state?.details) === details)) failures.push(`${label}: ${itemId} details differ`);
          if (!reported && item.terminal.status === 'completed') failures.push(`${label}: ${itemId} completed without a result`);
        }
      }));
    });
    await pool(jobs, 16, (job) => job());
    for (const failure of failures.slice(0, 20)) process.stdout.write(`CUT FAILURE ${failure}\n`);
    assert.equal(jobs.length, CUT_POINTS[name]!.reduce((total, count) => total + count, 0) * EXITS.length);
    assert.equal(failures.length, 0);
  });
}
