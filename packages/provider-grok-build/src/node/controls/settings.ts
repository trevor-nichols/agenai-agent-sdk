// ------------------------------------------------------------------------------------------------
//                settings.ts - Read complete Grok catalogs and session selects before projection
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';

import { isGrokBuildAutoCompactThreshold, isGrokBuildControlIdentifier, isGrokBuildControlModel } from '../../controlTypes.js';
import { GROK_BUILD_SESSION_HEADER_KEYS, recordGrokBuildValue as record } from '../nativeShape.js';
import { completeInventory, everySessionHeader, matchesGrokBuildThreshold } from './sessionClaims.js';

const SELECTION_HEADERS = [...GROK_BUILD_SESSION_HEADER_KEYS, 'models', 'modelState'];

export interface GrokEffortOption {
  readonly id: string;
  readonly value: string;
  readonly label: string;
  readonly isDefault: boolean;
}

export interface GrokModelOption {
  readonly id: string;
  readonly label: string;
  readonly contextWindow?: number;
  readonly isDefault?: boolean;
  readonly efforts: readonly GrokEffortOption[];
  readonly defaultEffort?: string;
}

interface Select {
  readonly current: string;
  readonly ids: readonly string[];
}

export interface GrokSessionOptions {
  readonly model: Select;
  readonly effort?: Select;
}

export interface GrokModelList {
  readonly current: string;
  readonly models: readonly GrokModelOption[];
  readonly acceptsUnlistedModelIds?: boolean;
}

export function grokBuildSettingReaders(safe: (value: string) => boolean, phase: 'open' | 'discover') {
  function incomplete(): never { throw new ControlError('incomplete', phase); }
  function ambiguous(): never { throw new ControlError('ambiguous', phase); }

  function identifier(value: unknown) {
    return isGrokBuildControlIdentifier(value) && safe(value) ? value : incomplete();
  }

  function label(value: unknown) {
    return typeof value === 'string' && value.length > 0 && value.length <= 160 && value.trim() === value
      && !/[\p{Cc}\p{Cf}]/u.test(value) && safe(value) ? value : incomplete();
  }

  function rows(value: unknown, cap: number) {
    if (!Array.isArray(value) || !value.length || value.length > cap) incomplete();
    return Array.from(value, record);
  }

  function unique(values: readonly string[]) {
    if (new Set(values).size !== values.length) ambiguous();
  }

  function complete(value: Readonly<Record<string, unknown>>) {
    if (!completeInventory(value)) incomplete();
  }

  function select(input: Readonly<Record<string, unknown>>, cap: number): Select {
    complete(input);
    if (input.type !== 'select') incomplete();
    const ids = rows(input.options, cap).map(row => {
      complete(row);
      return identifier(row.value);
    });
    unique(ids);
    const current = identifier(input.currentValue);
    if (!ids.includes(current)) incomplete();
    return { current, ids };
  }

  function config(value: unknown): GrokSessionOptions {
    const options = rows(value, 32);
    unique(options.map(option => identifier(option.id)));
    const model = options.find(option => option.id === 'model');
    const effort = options.find(option => option.id === 'reasoning_effort');
    if (!model) incomplete();
    if (options.some(option => (option.category === 'model' && option !== model)
      || (option.category === 'thought_level' && option !== effort))) ambiguous();
    return { model: select(model, 100), ...(effort && { effort: select(effort, 32) }) };
  }

  // Only x.ai/sessionConfig uses the legacy "mode" category for effort IDs.
  function legacySelection(value: unknown, model: string, effort: string | undefined, full: boolean) {
    const legacy = record(value);
    if (!full && legacy.options === undefined) return;
    complete(legacy);
    const options = rows(legacy.options, 132);
    for (const category of ['model', 'mode'] as const) {
      const group = options.filter(option => option.category === category);
      if (!group.length) continue;
      unique(group.map(option => identifier(option.id)));
      if (full && group.some(option => typeof option.selected !== 'boolean')) incomplete();
      const selected = group.filter(option => option.selected === true);
      if (selected.length > 1 || (full && !selected.length)) ambiguous();
      const expected = category === 'model' ? model : effort;
      if ((selected.length && selected[0]!.id !== expected) || group.some(option => option.id === expected && option.selected === false)) {
        throw new ControlError('mismatch', phase, category === 'model' ? 'model' : 'effort');
      }
    }
  }

  // An idle or notification header may supply only one active selector. Never
  // infer one from the sampling model, display alias or a catalog row's default.
  function selection(
    value: unknown, model: string, effort: string | undefined, source: 'opening' | 'roster' | 'sparse' = 'sparse',
  ) {
    const full = source === 'opening';
    if (source === 'roster') {
      // A roster needs its own selectors. A matching nested claim cannot replace a missing one.
      const resident = record(value);
      if (resident.modelId !== model) throw new ControlError('mismatch', phase, 'model');
      if ((resident.reasoningEffort == null) !== (effort === undefined)) throw new ControlError('mismatch', phase, 'effort');
    }
    let effortValue: string | undefined;
    function visit(input: unknown, depth: number) {
      if (depth > 6) incomplete();
      const header = record(input);
      for (const key of ['currentModelId', 'modelId', 'model_id']) {
        if (Object.hasOwn(header, key) && header[key] !== model) throw new ControlError('mismatch', phase, 'model');
      }
      for (const key of ['reasoningEffort', 'reasoning_effort']) {
        if (!Object.hasOwn(header, key)) continue;
        const claim = header[key];
        if (source === 'roster' && claim === null && effort === undefined) continue;
        if (!isGrokBuildControlIdentifier(claim) || !safe(claim)) throw new ControlError('mismatch', phase, 'effort');
        // model_changed can report either the option ID or its native value.
        if (source !== 'roster' && key === 'reasoning_effort' && claim === effort) continue;
        if (!effort || (effortValue !== undefined && claim !== effortValue)) throw new ControlError('mismatch', phase, 'effort');
        effortValue = claim;
      }
      if (Array.isArray(header.configOptions)) {
        for (const entry of header.configOptions) {
          const option = record(entry);
          if (!Object.hasOwn(option, 'currentValue')) continue;
          if (option.id === 'model' && option.currentValue !== model) throw new ControlError('mismatch', phase, 'model');
          if (option.id === 'reasoning_effort' && option.currentValue !== effort) throw new ControlError('mismatch', phase, 'effort');
        }
      }
      if (full && Object.hasOwn(header, 'availableModels')) {
        const modelIds = rows(header.availableModels, 100).map(entry => identifier(entry.modelId));
        unique(modelIds);
        if (!modelIds.includes(model)) throw new ControlError('mismatch', phase, 'model');
      }
      if (Object.hasOwn(header, 'x.ai/sessionConfig')) legacySelection(header['x.ai/sessionConfig'], model, effort, full);
      for (const key of SELECTION_HEADERS) {
        if (Object.hasOwn(header, key)) visit(header[key], depth + 1);
      }
    }
    visit(value, 0);
    return effortValue;
  }

  function opening(value: unknown) {
    const current = config(record(value).configOptions);
    const effortValue = selection(value, current.model.current, current.effort?.current, 'opening');
    return { current, effortValue };
  }

  function modelOption(row: Readonly<Record<string, unknown>>): GrokModelOption {
    complete(row);
    const id = identifier(row.modelId);
    if (row._meta != null && (typeof row._meta !== 'object' || Array.isArray(row._meta))) incomplete();
    const meta = record(row._meta);
    complete(meta);
    const support = meta.supportsReasoningEffort;
    if (support !== undefined && typeof support !== 'boolean') incomplete();
    if (!support && (meta.reasoningEffort !== undefined
      || (meta.reasoningEfforts !== undefined && !(Array.isArray(meta.reasoningEfforts) && !meta.reasoningEfforts.length)))) incomplete();
    const efforts = support ? rows(meta.reasoningEfforts, 32).map(entry => {
      complete(entry);
      if (entry.default !== undefined && typeof entry.default !== 'boolean') incomplete();
      const value = identifier(entry.value);
      return { id: identifier(entry.id), value, label: label(entry.label ?? value), isDefault: entry.default === true };
    }) : [];
    unique(efforts.map(option => option.id));
    unique(efforts.map(option => option.value));
    if (efforts.some(option => efforts.some(other => other !== option && other.value === option.id))) ambiguous();
    if (efforts.filter(option => option.isDefault).length > 1) ambiguous();
    const marked = efforts.find(option => option.isDefault);
    const preferred = efforts.find(option => option.value === meta.reasoningEffort);
    if (meta.reasoningEffort !== undefined && !preferred) incomplete();
    if (preferred && marked && preferred !== marked) ambiguous();
    // A configured preference alone does not prove which effort omission will select.
    const defaultEffort = preferred && preferred === marked ? preferred.id : undefined;
    const context = meta.totalContextTokens ?? meta.contextWindow;
    if (context !== undefined && (typeof context !== 'number' || !Number.isSafeInteger(context) || context < 1)) incomplete();
    if (row.default !== undefined && typeof row.default !== 'boolean') incomplete();
    return {
      id, label: label(row.name), efforts: efforts.map(option => ({ ...option, isDefault: option.id === defaultEffort })),
      ...(context !== undefined && { contextWindow: context }),
      ...(defaultEffort && { defaultEffort }),
      ...(row.default !== undefined && { isDefault: row.default }),
    };
  }

  function catalog(value: unknown): GrokModelList {
    const envelope = record(value);
    if (!everySessionHeader(envelope, completeInventory)) incomplete();
    if ('result' in envelope && ('availableModels' in envelope || 'currentModelId' in envelope)) ambiguous();
    const list = 'result' in envelope ? record(envelope.result) : envelope;
    if (list !== envelope && !everySessionHeader(list, completeInventory)) incomplete();
    const current = identifier(list.currentModelId);
    const acceptsUnlistedModelIds = record(list._meta).acceptsUnlistedModelIds;
    if (acceptsUnlistedModelIds !== undefined && typeof acceptsUnlistedModelIds !== 'boolean') incomplete();
    // Compare this capability across startup and authenticated catalogs. It
    // never grants eligibility to a model absent from the enumerated choices.
    const header = { current, ...(acceptsUnlistedModelIds !== undefined && { acceptsUnlistedModelIds }) };
    const models = rows(list.availableModels, 100).map(modelOption);
    unique(models.map(model => model.id));
    if (!models.some(model => model.id === current)) incomplete();
    if (models.filter(model => model.isDefault).length > 1) ambiguous();
    if (list.defaultModelId !== undefined) {
      const defaultModel = identifier(list.defaultModelId);
      if (!models.some(model => model.id === defaultModel)) incomplete();
      for (const model of models) if (model.isDefault !== undefined && model.isDefault !== (model.id === defaultModel)) ambiguous();
      return { ...header, models: models.map(model => ({ ...model, isDefault: model.id === defaultModel })) };
    }
    return { ...header, models };
  }

  // Before an authenticated list is available, only a process-wide catalog
  // can be held for comparison. Do not discard extra session or selection
  // claims by projecting an arbitrary notification down to its model rows.
  function startupCatalog(envelope: Readonly<Record<string, unknown>>) {
    const wrapped = Object.hasOwn(envelope, 'result');
    if (wrapped && Object.keys(envelope).length !== 1) ambiguous();
    const list = wrapped ? record(envelope.result) : envelope;
    if (Object.keys(list).some(key => !['currentModelId', 'defaultModelId', 'availableModels', '_meta'].includes(key))) ambiguous();
    if (Object.hasOwn(list, '_meta') && (!list._meta || typeof list._meta !== 'object' || Array.isArray(list._meta)
      || Object.keys(list._meta).some(key => key !== 'acceptsUnlistedModelIds'))) ambiguous();
    return catalog(list);
  }

  function sampling(info: Readonly<Record<string, unknown>>, envelope: unknown = info) {
    const model = identifier(info.model);
    if (!isGrokBuildControlModel(model)) incomplete();
    const turns = info.turns;
    if (turns !== undefined && (typeof turns !== 'number' || !Number.isSafeInteger(turns) || turns < 0)) incomplete();
    const threshold = record(info.context).autoCompactThresholdPercent;
    const verified = isGrokBuildAutoCompactThreshold(threshold) && matchesGrokBuildThreshold(info, threshold)
      && (envelope === info || matchesGrokBuildThreshold(envelope, threshold));
    return { model, turns, ...(info.resolvedModelId != null && { resolvedModelId: identifier(info.resolvedModelId) }),
      ...(verified && { autoCompactThresholdPercent: threshold }) };
  }

  return { identifier, config, opening, selection, catalog, startupCatalog, sampling };
}
