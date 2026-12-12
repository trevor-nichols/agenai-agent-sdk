// ------------------------------------------------------------------------------------------------
//                settingsInterleavings.test.ts - Every interleaving of the session settings controller, against item 7's oracle (item 7, D60, rounds 28 and 29)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { driveSettings } from './support/settingsDriver.js';
import { settingsViolations, UNREADABLE, type Interleaving, type ModelSetting, type ModelValues, type SettingsEvent, type SettingsScenario, type Step,
  type WriteFate } from './support/settingsModel.js';

/** A fresh session (OpenCode's own agent and model), a resumed one holding a custom agent, and one whose agent OpenCode reports unreadable. */
const STARTS: readonly ModelValues[] = [{}, { agent: 'review', model: 'sol' }, { agent: UNREADABLE, model: 'sol' }];
/** The session's configuration when it opens: none, a model chosen, an agent chosen. */
const CONFIGURATIONS: readonly ReadonlyMap<ModelSetting, string>[] = [new Map(), new Map([['model', 'openai/terra']]), new Map([['agent', 'build']])];
const STEPS: readonly Step[] = ['turn', 'plan', 'select-agent', 'select-agent-default', 'select-model', 'select-model-default', 'default-changes',
  'default-unread', 'other-client', 'other-client-plan'];
const WRITE_FATES: readonly WriteFate[] = ['refused', 'lost-applied', 'lost', 'ignored'];
const OPS = ['close', 'abort', 'select-agent'] as const;
/** While a turn runs: a selection then is refused before the controller, on both servers (`settingsRunning.test.ts`). */
const RUNNING_OPS: readonly Extract<Interleaving, { at: 'running' }>['op'][] = ['close', 'abort'];

function* sequences(length: number): Iterable<readonly Step[]> {
  if (length === 0) return yield [];
  for (const shorter of sequences(length - 1)) {
    yield shorter;
    if (shorter.length === length - 1) for (const step of STEPS) yield [...shorter, step];
  }
}
const unique = (length: number) => [...new Map([...sequences(length)].map((steps) => [steps.join(' '), steps])).values()];

/** Every scenario, on each server, departs from item 7 and D60 nowhere the oracle can see; returns each request's kind. */
async function check(scenario: SettingsScenario, servers: readonly ('spawned' | 'attached')[]): Promise<readonly ('read' | 'write')[]> {
  let kinds: readonly ('read' | 'write')[] = [];
  for (const server of servers) {
    const driven = await driveSettings(scenario, server);
    kinds = driven.kinds;
    const label = `${server} ${JSON.stringify({ ...scenario, configuration: [...scenario.configuration], fates: [...scenario.fates] })}`;
    assert.deepEqual(settingsViolations(scenario, driven.events, driven.reported), [], label);
  }
  return kinds;
}

test('every write sent, accepted, refused, answered unapplied, or left unanswered applied or not, and every failed read, over every '
  + 'sequence of up to three turns, plan turns, selections, changes to OpenCode\'s own agent and another client\'s change, from a fresh, '
  + 'a resumed or an unreadable session, meets item 7', { timeout: 900_000 }, async (t) => {
  let scenarios = 0;
  for (const start of STARTS) {
    for (const configuration of CONFIGURATIONS) {
      for (const steps of unique(3)) {
        const base = { start, configuration, steps, fates: new Map() } as const;
        const requests = await check(base, ['spawned']);
        scenarios += 1;
        for (const [at, kind] of requests.entries()) {
          for (const fate of kind === 'write' ? WRITE_FATES : ['fail' as const]) {
            await check({ ...base, fates: new Map([[at, fate]]) }, ['spawned']);
            scenarios += 1;
          }
        }
      }
    }
  }
  t.diagnostic(`${scenarios} scenarios`);
});

test('a stop or close after a selection, or with the configuration\'s selections still pending, before the turn\'s first request (its read) '
  + 'or before the first one carrying a setting (its first switch) is sent, then another turn, on spawned and attached servers: what no '
  + 'request carried is unsent, never refused (the next turn carries it) and never a lost write (close puts nothing back for it)', { timeout: 300_000 }, async (t) => {
  let scenarios = 0;
  const selections: readonly (Step | undefined)[] = [undefined, 'select-agent', 'select-agent-default', 'select-model', 'select-model-default'];
  for (const start of STARTS) {
    for (const configuration of CONFIGURATIONS) {
      for (const selection of selections) {
        for (const [middle, last] of [['turn', 'turn'], ['turn', 'plan'], ['plan', 'turn'], ['plan', 'plan']] as const) {
          const base = { start, configuration, steps: [...(selection ? [selection] : []), middle, last], fates: new Map() } as const;
          const { events } = await driveSettings(base, 'spawned');
          const turn = events.find((event): event is Extract<SettingsEvent, { type: 'call' }> => event.type === 'call' && event.kind === middle)!;
          const requests = events.filter((event): event is Extract<SettingsEvent, { type: 'request' }> => event.type === 'request');
          const read = requests.findIndex((event) => event.job === turn.job);
          const write = requests.findIndex((event) => event.job === turn.job && event.kind === 'write');
          for (const at of write < 0 ? [read] : [read, write]) {
            for (const op of ['abort', 'close'] as const) {
              await check({ ...base, interleaving: { at, op } }, ['spawned', 'attached']);
              scenarios += 1;
            }
          }
        }
      }
    }
  }
  t.diagnostic(`${scenarios} scenarios`);
});

test('close, a turn\'s cancellation and another selection at every request of every job, and close or a cancellation while a turn runs '
  + 'after its prompt, over every sequence of up to two steps, on spawned and attached servers, whatever that request\'s fate, meet '
  + 'item 7: close always last, nothing written while a turn runs', { timeout: 900_000 }, async (t) => {
  let scenarios = 0;
  for (const start of STARTS) {
    for (const configuration of CONFIGURATIONS) {
      for (const steps of unique(2)) {
        const base = { start, configuration, steps, fates: new Map() } as const;
        const requests = await check(base, ['spawned']);
        if (steps.includes('turn') || steps.includes('plan')) {
          for (const op of RUNNING_OPS) {
            await check({ ...base, interleaving: { at: 'running', op } }, ['spawned', 'attached']);
            scenarios += 1;
          }
        }
        for (const [at, kind] of requests.entries()) {
          for (const op of OPS) {
            for (const fate of kind === 'write' ? (['ok', ...WRITE_FATES] as const) : (['ok', 'fail'] as const)) {
              await check({ ...base, fates: fate === 'ok' ? new Map() : new Map([[at, fate]]), interleaving: { at, op } }, ['spawned', 'attached']);
              scenarios += 1;
            }
          }
        }
      }
    }
  }
  t.diagnostic(`${scenarios} scenarios`);
});
