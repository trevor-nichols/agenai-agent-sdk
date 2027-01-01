// ------------------------------------------------------------------------------------------------
//                catalog.ts - Read one complete Claude Code model response without repairing partial rows
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import { AGENT_CONFIGURATION_LABEL_MAX_LENGTH, AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH } from '@agen-ai/agent-protocol';
import { containsHostSensitiveMaterial, ControlError } from '@agen-ai/provider-kit';
import { snapshotControlData } from '@agen-ai/provider-kit/node';

import {
  claudeCodeControlFields, claudeCodeToolRules, isClaudeCodeControlEffort, isClaudeCodeControlMode, isClaudeCodeControlModel,
  isClaudeCodeSelector, type ClaudeCodeControlMenu, type ClaudeCodeControlModel, type ClaudeCodeControlSourcePolicy,
} from '../../controlTypes.js';
import { isClaudeCodeSourcePolicy } from './sourcePolicy.js';
import { claudeCodeAppliedMode } from '../permissionModes.js';

const flagKeys = ['supportsEffort', 'supportsAdaptiveThinking', 'supportsThinkingOff', 'supportsFastMode', 'supportsAutoMode'] as const;
type Exclusion = ClaudeCodeControlMenu['exclusions'][number];

function invalid(code: Exclusion['reason'] = 'incomplete', field: Exclusion['field'] = 'model'): never {
  throw new ControlError(code, 'discover', field);
}

function identifier(value: unknown): string {
  if (!isClaudeCodeControlModel(value)) invalid();
  if (containsHostSensitiveMaterial(value)) invalid('denied');
  return value;
}

function row(value: string, data: Record<string, unknown>): ClaudeCodeControlModel {
  const { displayName, supportedEffortLevels: levels } = data;
  if (typeof displayName !== 'string' || !displayName || displayName.length > AGENT_CONFIGURATION_LABEL_MAX_LENGTH
    || !displayName.isWellFormed() || displayName.trim() !== displayName || /[\p{Cc}\p{Cf}]/u.test(displayName)) invalid();
  if (containsHostSensitiveMaterial(displayName) || /[\\/]|\[REDACTED\]|\S@\S/iu.test(displayName)) invalid('denied');
  const flags: Partial<Record<typeof flagKeys[number], boolean>> = {};
  for (const key of flagKeys) {
    if (!(key in data)) continue;
    const flag = data[key];
    if (typeof flag !== 'boolean') invalid();
    flags[key] = flag;
  }
  if (levels !== undefined) {
    if (!Array.isArray(levels) || levels.length > AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH
      || !levels.every(isClaudeCodeControlEffort)) invalid('incomplete', 'effort');
    if (new Set(levels).size !== levels.length || (levels.length && flags.supportsEffort === false)) invalid('ambiguous', 'effort');
  }
  return {
    value, displayName, ...flags,
    ...(data.resolvedModel !== undefined && { resolvedModel: identifier(data.resolvedModel) }),
    ...(levels !== undefined && { supportedEffortLevels: levels }),
  };
}

function modes(choices: readonly string[], exclusions: Exclusion[]) {
  if (!Array.isArray(choices) || choices.length > AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH) invalid('incomplete', 'permissionMode');
  const applied = new Set<string>();
  const eligible: string[] = [];
  for (const choice of choices) {
    if (typeof choice !== 'string') invalid('incomplete', 'permissionMode');
    const mode = claudeCodeAppliedMode(choice);
    if (!isClaudeCodeControlMode(mode)) {
      exclusions.push({ field: 'permissionMode', reason: 'unsupported' });
      continue;
    }
    if (applied.has(mode)) invalid('ambiguous', 'permissionMode');
    applied.add(mode);
    if (mode === 'bypassPermissions' && process.getuid?.() === 0) exclusions.push({ field: 'permissionMode', reason: 'denied' });
    else eligible.push(choice);
  }
  return eligible;
}

/** The source owner compares a second independent read against this immutable projection before opening. */
export function readClaudeCodeControlMenu(
  models: unknown, permissionModes: readonly string[], sourcePolicy?: ClaudeCodeControlSourcePolicy,
  launchOptions?: ClaudeCodeControlMenu['launchOptions'],
): ClaudeCodeControlMenu {
  let rows: unknown;
  try {
    rows = snapshotControlData(models, 1024 * 1024);
    permissionModes = snapshotControlData(permissionModes);
    if (sourcePolicy !== undefined) sourcePolicy = snapshotControlData(sourcePolicy);
  } catch { invalid(); }
  if (!Array.isArray(rows) || rows.length > AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH) invalid();
  if (!rows.length) invalid('unknown');
  if (sourcePolicy !== undefined && !isClaudeCodeSourcePolicy(sourcePolicy)) invalid('denied', 'settingSources');
  const exclusions: Exclusion[] = [];
  const eligible: ClaudeCodeControlModel[] = [];
  const selectors = new Set<string>();
  const targets = new Map<string, object>();
  for (const data of rows) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) invalid();
    const value = identifier(data.value);
    if (selectors.has(value)) invalid('ambiguous');
    selectors.add(value);
    if (!isClaudeCodeSelector(value)) {
      exclusions.push({ field: 'model', model: value, reason: 'unsupported' });
      continue;
    }
    const model = row(value, data);
    const { value: selector, resolvedModel, displayName: _label, ...capabilities } = model;
    const target = resolvedModel ?? selector;
    if (!isClaudeCodeSelector(target) || /^(?:haiku|sonnet|opus|opusplan|fable)(?:\[1m\])?$/iu.test(target)) {
      exclusions.push({ field: 'model', model: value, reason: 'ambiguous' });
      continue;
    }
    if (targets.has(target) && !isDeepStrictEqual(targets.get(target), capabilities)) invalid('ambiguous');
    targets.set(target, capabilities);
    if (!model.supportedEffortLevels?.length) {
      exclusions.push({ field: 'effort', model: value, reason: model.supportsEffort === false ? 'unsupported' : 'unknown' });
    }
    eligible.push(model);
  }
  for (const model of eligible) {
    const target = eligible.find(entry => entry.value === model.resolvedModel);
    if (target?.resolvedModel && target.resolvedModel !== target.value) invalid('ambiguous');
  }
  return snapshotControlData<ClaudeCodeControlMenu>({
    version: 1, fields: claudeCodeControlFields, toolRules: claudeCodeToolRules,
    models: eligible, permissionModes: modes(permissionModes, exclusions),
    ...(sourcePolicy && { sourcePolicy }), ...(launchOptions && { launchOptions }), exclusions,
  }, 1024 * 1024);
}
