// ------------------------------------------------------------------------------------------------
//                settingsVariants.test.ts - Every interleaving of model and variant writes against per-model menus, by item 7's oracle with D1 (EP-20261205-001)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { driveSettings } from './support/settingsDriver.js';
import { settingsViolations, type ConfigurationKey, type ModelValues, type SettingsScenario, type Step, type WriteFate } from './support/settingsModel.js';

/** A fresh session, and one resumed on Terra with none, which `menu-drops` takes from Terra's list. */
const STARTS: readonly ModelValues[] = [{}, { agent: 'review', model: 'terra:none' }];
/** The session's configuration when it opens: none, Terra with none, and none on OpenCode's own model (Sol, which lacks it). */
const CONFIGURATIONS: readonly ReadonlyMap<ConfigurationKey, string>[] = [new Map(),
  new Map([['model', 'openai/terra'], ['variant', 'none']]), new Map([['variant', 'none']])];
const STEPS: readonly Step[] = ['turn', 'plan', 'select-model', 'select-model-default', 'select-variant', 'select-variant-default', 'menu-drops'];
const WRITE_FATES: readonly WriteFate[] = ['refused', 'lost-applied', 'lost', 'ignored'];

function* sequences(length: number): Iterable<readonly Step[]> {
  if (length === 0) return yield [];
  for (const shorter of sequences(length - 1)) {
    yield shorter;
    if (shorter.length === length - 1) for (const step of STEPS) yield [...shorter, step];
  }
}
const unique = (length: number) => [...new Map([...sequences(length)].map((steps) => [steps.join(' '), steps])).values()];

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

test('every write fate and failed read, over every sequence of up to three turns, plan turns, model and variant selections and a menu '
  + 'that drops the chosen variant, writes no variant its model lists not, and otherwise meets item 7', { timeout: 300_000 }, async (t) => {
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

test('close, a turn\'s cancellation and another selection at every request, over every sequence of up to two such steps, on spawned and '
  + 'attached servers, write no variant its model lists not', { timeout: 300_000 }, async (t) => {
  let scenarios = 0;
  for (const start of STARTS) {
    for (const configuration of CONFIGURATIONS) {
      for (const steps of unique(2)) {
        const base = { start, configuration, steps, fates: new Map() } as const;
        const requests = await check(base, ['spawned']);
        for (const at of requests.keys()) {
          for (const op of ['close', 'abort', 'select-agent'] as const) {
            await check({ ...base, interleaving: { at, op } }, ['spawned', 'attached']);
            scenarios += 1;
          }
        }
      }
    }
  }
  t.diagnostic(`${scenarios} scenarios`);
});
