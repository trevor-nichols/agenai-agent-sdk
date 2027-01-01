// ------------------------------------------------------------------------------------------------
//                probePairs.ts - Bounded model and effort checks on an owned empty Grok session
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import { ControlError } from '@agen-ai/provider-kit';
import { snapshotControlData } from '@agen-ai/provider-kit/node';

import {
  grokBuildControlFields, isGrokBuildControlModel, type GrokBuildControlEffort,
  type GrokBuildControlMenu, type GrokBuildControlModel,
} from '../../controlTypes.js';
import type { GrokModelList, GrokModelOption, GrokSessionOptions } from './settings.js';

type ProbeSample = Readonly<{ model: string; resolvedModelId?: string; autoCompactThresholdPercent?: number }>;

interface Probe {
  readonly catalog: GrokModelList;
  readonly toolIds?: GrokBuildControlMenu['toolIds'];
  readonly includedToolIds?: GrokBuildControlMenu['includedToolIds'];
  readonly denyRules?: GrokBuildControlMenu['denyRules'];
  readonly launchOptions?: GrokBuildControlMenu['launchOptions'];
  readonly permissionModes: GrokBuildControlMenu['permissionModes'];
  readonly autoCompactThresholdPercent?: number;
  readonly original: ProbeSample;
  readonly state: () => GrokSessionOptions;
  readonly select: (configId: 'model' | 'reasoning_effort', value: string) => Promise<void>;
  readonly idle: () => Promise<ProbeSample>;
}

// Every probe gets an independent read. Reserve the final model/effort and idle read for restoration.
const MAX_PROBES = 64;

export function matchesGrokModel(state: GrokSessionOptions, row: GrokModelOption) {
  if (state.model.current !== row.id) return false;
  if (!row.efforts.length) return state.effort === undefined;
  const ids = state.effort?.ids;
  return ids !== undefined && ids.length === row.efforts.length && row.efforts.every(option => ids.includes(option.id));
}

/** The active model can differ from discovery. Its menu and every other offered pair must still match. */
export function matchesGrokMenu(menu: GrokBuildControlMenu, list: GrokModelList, current: GrokSessionOptions) {
  const offered = new Set(menu.models.map(model => model.id));
  const eligible = list.models.filter(row => offered.has(row.id));
  if (eligible.length !== menu.models.length) return false;
  for (const id of [...list.models.map(model => model.id), ...current.model.ids]) {
    if (!offered.has(id) && !menu.exclusions.some(item => item.field === 'model' && item.model === id)) return false;
  }
  return eligible.every((fresh, index) => {
    const row = menu.models[index]!;
    if (!current.model.ids.includes(row.id) || row.id !== fresh.id || row.label !== fresh.label
      || row.contextWindow !== fresh.contextWindow || row.isDefault !== fresh.isDefault) return false;
    if (fresh.id === current.model.current && !matchesGrokModel(current, fresh)) return false;
    const options = fresh.efforts.filter(option => !menu.exclusions.some(item => item.field === 'effort'
      && item.model === row.id && item.effort === option.id));
    return options.length === row.efforts.length && options.every((next, position) => {
      const prior = row.efforts[position]!;
      return prior.id === next.id && prior.value === next.value && prior.label === next.label && prior.isDefault === next.isDefault;
    });
  });
}

export async function probeGrokBuildPairs(input: Probe): Promise<GrokBuildControlMenu> {
  const threshold = input.autoCompactThresholdPercent;
  const missingThreshold = new Set<string>();
  // A setter acknowledgement can precede its notifications. Settle the
  // acknowledged state before another mutation, even for an excluded pair.
  async function select(key: 'model' | 'reasoning_effort', value: string) {
    await input.select(key, value);
    const sample = await input.idle();
    if (threshold !== undefined && sample.autoCompactThresholdPercent === undefined) {
      // A declined effort is never offered. Every accepted effort and every
      // model-only read, including restoration, must independently qualify.
      const state = input.state();
      if (key === 'model' || state.effort?.current === value) missingThreshold.add(state.model.current);
    }
    return sample;
  }

  const initial = input.state();
  if (input.original.autoCompactThresholdPercent === undefined) missingThreshold.add(initial.model.current);
  const models: GrokBuildControlModel[] = [];
  const exclusions: GrokBuildControlMenu['exclusions'][number][] = [];
  let remaining = MAX_PROBES;
  if (!input.catalog.models.some(row => matchesGrokModel(initial, row))) throw new ControlError('mismatch', 'discover');
  for (const model of initial.model.ids) {
    if (!input.catalog.models.some(row => row.id === model)) exclusions.push({ field: 'model', model, reason: 'incomplete' });
  }
  // Collect every model-only observation first. An explicit effort can persist
  // across subsequent model selections, making later baselines untrustworthy.
  const baselines: { row: GrokModelOption; state: GrokSessionOptions; baseline: Probe['original'] }[] = [];
  for (const row of input.catalog.models) {
    const model = row.id;
    if (!isGrokBuildControlModel(model) || !initial.model.ids.includes(model) || remaining === 0) {
      exclusions.push({ field: 'model', model, reason: remaining === 0 ? 'incomplete' : 'unsupported' });
      continue;
    }
    remaining--;
    const baseline = await select('model', model);
    const state = input.state();
    if (!isDeepStrictEqual(initial.model.ids, state.model.ids)) throw new ControlError('stale', 'discover');
    if (!matchesGrokModel(state, row)) {
      exclusions.push({ field: 'model', model, reason: 'incomplete' });
      continue;
    }
    baselines.push({ row, state, baseline });
  }
  for (const { row, state, baseline } of baselines) {
    const model = row.id;
    const efforts: GrokBuildControlEffort[] = [];
    for (const option of row.efforts) {
      if (remaining === 0) {
        exclusions.push({ field: 'effort', model, effort: option.id, reason: 'incomplete' });
        continue;
      }
      remaining--;
      await select('model', model);
      const active = input.state();
      if (!matchesGrokModel(active, row) || !isDeepStrictEqual(initial.model.ids, active.model.ids)) {
        throw new ControlError('mismatch', 'discover');
      }
      const { model: samplingModel } = await select('reasoning_effort', option.id);
      const applied = input.state();
      if (!matchesGrokModel(applied, row) || !isDeepStrictEqual(initial.model.ids, applied.model.ids)) {
        throw new ControlError('mismatch', 'discover');
      }
      if (applied.effort?.current !== option.id) {
        exclusions.push({ field: 'effort', model, effort: option.id, reason: 'denied' });
        continue;
      }
      const current = model === initial.model.current ? initial.effort : state.effort;
      efforts.push({ ...option, samplingModel, current: option.id === current?.current });
    }
    // Only certify a declared default when the model-only and explicit reads agree.
    const inherited = row.efforts.length === 0 ? { samplingModel: baseline.model }
      : row.defaultEffort && state.effort?.current === row.defaultEffort
        && efforts.some(entry => entry.id === row.defaultEffort && entry.samplingModel === baseline.model)
        ? { effort: row.defaultEffort, samplingModel: baseline.model } : undefined;
    if (!efforts.length && !inherited) {
      exclusions.push({ field: 'model', model, reason: 'incomplete' });
      continue;
    }
    models.push({
      id: model, label: row.label, current: initial.model.current === model, efforts,
      ...(row.contextWindow !== undefined && { contextWindow: row.contextWindow }),
      ...(row.isDefault !== undefined && { isDefault: row.isDefault }),
      ...(baseline.resolvedModelId && { resolvedModelId: baseline.resolvedModelId }),
      ...(inherited && { inherited }),
    });
  }

  // A rejected/uncertain transport retires this process. Never retry a lost mutation.
  if (remaining < MAX_PROBES) {
    let sampling = await select('model', initial.model.current);
    const restored = input.state();
    if (restored.model.current !== initial.model.current) throw new ControlError('uncertain', 'discover');
    if (initial.effort) {
      if (!restored.effort?.ids.includes(initial.effort.current)) throw new ControlError('uncertain', 'discover');
      sampling = await select('reasoning_effort', initial.effort.current);
    }
    if (!isDeepStrictEqual(input.state(), initial) || sampling.model !== input.original.model) {
      throw new ControlError('uncertain', 'discover');
    }
  }
  if (!models.length) throw new ControlError('incomplete', 'discover');
  return snapshotControlData({
    version: 1, fields: grokBuildControlFields, permissionModes: input.permissionModes, exclusions,
    launchOptions: input.launchOptions ?? [],
    ...(input.launchOptions?.includes('disallowedTools') && { toolIds: input.toolIds }),
    ...(input.launchOptions?.includes('tools') && { includedToolIds: input.includedToolIds }),
    ...(input.launchOptions?.includes('denyRules') && { denyRules: input.denyRules }),
    models: models.map(row => threshold === undefined || missingThreshold.has(row.id)
      ? row : { ...row, autoCompactThresholdPercent: threshold }),
  }, 512 * 1024);
}
