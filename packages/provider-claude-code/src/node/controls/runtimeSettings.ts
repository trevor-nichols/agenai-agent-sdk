// ------------------------------------------------------------------------------------------------
//                runtimeSettings.ts - Check native Claude settings and startup context
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import { ControlError } from '@agen-ai/provider-kit';

import { isClaudeCodeSelector, type ClaudeCodeControlMenu } from '../../controlTypes.js';
import { isNativeRecord, nativeCount, nativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeControlRuntime } from './runtime.js';

type Phase = 'open' | 'send';

const compactEnvironment = [
  'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT',
];

/** Managed settings can supply an independent window or environment. Never infer that
 * another model's spelling is unrelated to the active alias, provider or dated model. */
export function verifyRuntimeSettings(
  { selection }: ClaudeCodeControlRuntime, settings: unknown, flags: readonly unknown[], phase: Phase,
) {
  const { sandbox, autoCompactWindow: window, autoCompactPercent: percent, compaction } = selection;
  const { effective } = nativeRecord(settings);
  if (sandbox && (!isDeepStrictEqual(nativeRecord(effective).sandbox, sandbox)
    || flags.length !== 1 || !isDeepStrictEqual(nativeRecord(flags[0]).sandbox, sandbox))) {
    throw new ControlError('mismatch', phase, 'sandbox');
  }
  const tuned = window !== undefined || percent !== undefined;
  const field = window !== undefined ? 'autoCompactWindow' : 'autoCompactPercent';
  if (tuned && !isNativeRecord(effective)) throw new ControlError('incomplete', phase, field);
  for (const row of [effective, ...flags]) {
    const record = nativeRecord(row);
    for (const key of ['autoMemoryEnabled', 'fastMode'] as const) {
      if (selection[key] !== undefined && Object.hasOwn(record, key) && record[key] !== selection[key]) {
        throw new ControlError('mismatch', phase, key);
      }
    }
    if (compaction !== undefined && Object.hasOwn(record, 'autoCompactEnabled') && record.autoCompactEnabled !== (compaction === 'auto')) {
      throw new ControlError('mismatch', phase, 'compaction');
    }
    if (!tuned) continue;
    const { modelSettings, env } = record;
    if ((env !== undefined && (!isNativeRecord(env) || compactEnvironment.some(key => Object.hasOwn(env, key))))
      || (modelSettings !== undefined && (!isNativeRecord(modelSettings) || Object.values(modelSettings).some(model =>
        !isNativeRecord(model) || Object.hasOwn(model, 'autoCompactWindow'))))
      || ((row === effective || Object.hasOwn(record, 'autoCompactWindow')) && record.autoCompactWindow !== window)) {
      throw new ControlError('mismatch', phase, field);
    }
  }
}

// The [1m] suffix describes a context window. Resolve aliases only through the
// approved menu. A bare alias without a reported target cannot disprove the model.
function contextModel(menu: ClaudeCodeControlMenu, value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const selector = value.replace(/\[1M\]$/u, '[1m]');
  if (!isClaudeCodeSelector(selector)) return;
  const base = selector.replace(/\[1m\]$/u, '');
  const row = menu.models.find(entry => entry.value === selector) ?? menu.models.find(entry => entry.value === base);
  return row?.resolvedModel?.replace(/\[1m\]$/u, '') ?? (base.startsWith('claude-') ? base : undefined);
}

/** Context can contradict a concrete choice, but only the primary stream can confirm it. */
export function verifyContextModel({ menu, selection }: ClaudeCodeControlRuntime, model: unknown): void {
  const expected = contextModel(menu, selection.model);
  const actual = contextModel(menu, model);
  if (expected && actual && expected !== actual) throw new ControlError('mismatch', 'open', 'model');
}

export function verifyCompactionContext({ selection, observer }: ClaudeCodeControlRuntime, context: unknown) {
  const { isAutoCompactEnabled, autoCompactThreshold, autocompactSource, maxTokens } = nativeRecord(context);
  const { compaction, autoCompactWindow, autoCompactPercent } = selection;
  if (typeof isAutoCompactEnabled === 'boolean') {
    observer.reported('autoCompactEnabled', 'context', isAutoCompactEnabled);
    if (compaction && isAutoCompactEnabled !== (compaction === 'auto')) throw new ControlError('mismatch', 'open', 'compaction');
  }
  const threshold = nativeCount(autoCompactThreshold);
  if (threshold !== undefined) observer.reported('autoCompactThreshold', 'context', threshold);
  if (autoCompactWindow === undefined && autoCompactPercent === undefined) return;
  if (isAutoCompactEnabled !== true) throw new ControlError('incomplete', 'open', 'autoCompactEnabled');
  if (!threshold) throw new ControlError('incomplete', 'open', 'autoCompactThreshold');
  if (autoCompactWindow !== undefined) {
    const actual = nativeCount(maxTokens);
    if (!actual || autocompactSource === undefined) throw new ControlError('incomplete', 'open', 'autoCompactWindow');
    if (autocompactSource !== 'settings') throw new ControlError('mismatch', 'open', 'autoCompactWindow');
    observer.reported('autoCompactWindow', 'context', actual);
    if (actual !== autoCompactWindow) throw new ControlError('mismatch', 'open', 'autoCompactWindow');
    if (threshold > actual) throw new ControlError('mismatch', 'open', 'autoCompactThreshold');
  }
}

function empty(value: unknown) {
  return Array.isArray(value) && value.length === 0;
}

/** This is a native command sandbox report. It makes no claim about external processes
 * such as hooks or MCP, nor about which commands actually ran in the sandbox. */
export function verifySandboxDialog({ observer }: ClaudeCodeControlRuntime, value: unknown, phase: Phase) {
  if (!isNativeRecord(value)) throw new ControlError('incomplete', phase, 'sandboxReady');
  const dependencies = nativeRecord(value.dependencies);
  const ready = value.supported === true && value.enabled === true && value.enabled_in_settings === true
    && value.locked === true && value.overrides_locked === true && value.mode === 'regular'
    && value.unsandboxed_fallback === false && empty(value.excluded_commands)
    && empty(dependencies.errors) && empty(dependencies.warnings);
  if (!ready || phase === 'open') observer.reported('sandboxReady', 'getSandboxDialog', ready);
  if (!ready) throw new ControlError('mismatch', phase, 'sandboxReady');
}
