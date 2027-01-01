// ------------------------------------------------------------------------------------------------
//                startup.ts - Verify the owned Claude query before publishing a binding
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import { ControlError, controlReason, createAbortScope } from '@agen-ai/provider-kit';

import { claudeCodeModeConflict, claudeCodeNeedsPermissionMode, conflictsWithClaudeCodeFastMode, isClaudeCodeControlEffort, isClaudeCodeControlMode } from '../../controlTypes.js';
import { isNativeRecord, nativeCount, nativeRecord, type NativeRecord } from '../sdk/contracts.js';
import { abortable, type ClaudeCodeNativeConnection } from '../session/native.js';
import { readClaudeCodeControlMenu } from './catalog.js';
import { registeredClaudeCodeSettings } from './options.js';
import { verifyCompactionContext, verifyContextModel, verifyRuntimeSettings, verifySandboxDialog } from './runtimeSettings.js';
import type { ClaudeCodeControlRuntime } from './runtime.js';
import { verifyClaudeCodeToolRules } from './toolRules.js';

type Query = object;
type Read = 'getSandboxDialog' | 'getHooksListing' | 'listPermissionRules' | 'getContextUsage' | 'supportedModels';

/** Each read is independent. A timed-out read cannot write evidence when its reply finally arrives. */
async function read(query: Query, name: Read, signal: AbortSignal): Promise<unknown> {
  try {
    signal.throwIfAborted();
    const call = Reflect.get(query, name);
    if (typeof call !== 'function') return undefined;
    const args = name === 'getContextUsage' ? [{ detail: 'summary' }] : [];
    return await abortable(Promise.resolve(Reflect.apply(call, query, args)), signal);
  } catch {
    return undefined;
  }
}

function list(value: unknown): value is NativeRecord[] {
  return Array.isArray(value) && value.length <= 4096 && Array.from(value).every(isNativeRecord);
}

// A hook listing cannot establish whether any hooks executed.
function hooksCount(control: ClaudeCodeControlRuntime, value: unknown, settings: unknown): number | undefined {
  const { events, hooks, policy, withheld, truncated, errors, bareMode, safeMode } = nativeRecord(value);
  if (withheld !== undefined || truncated !== undefined || errors !== undefined) return undefined;
  if (!list(events) || !list(hooks) || !isNativeRecord(policy) || policy.policyUnreadable !== undefined
    || !['disabledByPolicy', 'managedOnly', 'pluginOnly', 'allDisabled'].every(key => typeof policy[key] === 'boolean')
    || nativeCount(policy.policyHookCount) === undefined) return undefined;
  const remaining = new Map<string, number>();
  for (const entry of events) {
    const count = nativeCount(entry.hookCount);
    if (!count || typeof entry.name !== 'string' || !entry.name || remaining.has(entry.name)) return undefined;
    remaining.set(entry.name, count);
  }
  for (const item of hooks) {
    if (typeof item.event !== 'string' || typeof item.type !== 'string' || typeof item.source !== 'string') return undefined;
    const left = remaining.get(item.event);
    if (!left) return undefined;
    remaining.set(item.event, left - 1);
  }
  if ([...remaining.values()].some(Boolean)) return;
  const registered = control.approvedSources?.settings?.hooks;
  if (!registered) return hooks.length;

  // A listing alone has display strings, not the exact argv. Require the original
  // descriptors in the settings report and a distinct enabled row for each one.
  const { effective, sources } = nativeRecord(settings);
  if (!list(sources) || !isDeepStrictEqual(nativeRecord(effective).hooks, registered)
    || safeMode !== undefined || bareMode !== undefined || policy.disabledByPolicy || policy.managedOnly
    || policy.pluginOnly || policy.allDisabled) return;
  const flags = sources.filter(row => row.source === 'flagSettings');
  if (flags.length !== 1 || !isDeepStrictEqual(nativeRecord(flags[0]?.settings).hooks, registered)) return;
  const rows = hooks.filter(row => row.source === 'flagSettings');
  for (const [event, groups] of Object.entries(registered)) {
    for (const group of groups) for (const hook of group.hooks) {
      const index = rows.findIndex(row => row.event === event && row.matcher === (group.matcher ?? '')
        && row.type === 'command' && row.commandText === hook.command && row.disabled === undefined);
      if (index < 0) return;
      rows.splice(index, 1);
    }
  }
  return rows.length ? undefined : hooks.length;
}

// Flag and merged views can be sparse. A missing view cannot establish delivery, but
// an explicit contradiction invalidates the approved input even if its file is unchanged.
export function verifyClaudeCodeSources(
  settings: unknown, phase: 'discover' | 'open' | 'send', control?: ClaudeCodeControlRuntime,
): void {
  const { sources, effective } = nativeRecord(settings);
  if (!list(sources)) throw new ControlError('incomplete', phase, 'settingSources');
  const registered = control ? Object.entries(registeredClaudeCodeSettings(control)) : [];
  function compare(report: unknown) {
    for (const [key, expected] of registered) {
      if (isNativeRecord(report) && Object.hasOwn(report, key) && !isDeepStrictEqual(report[key], expected)) {
        const field = key === 'plansDirectory' || key === 'autoMemoryDirectory' ? key : 'inlineSettings';
        throw new ControlError('mismatch', phase, field);
      }
    }
  }

  compare(effective);
  const flags: unknown[] = [];
  const pending = new Set<string>(control?.selection.settingSources.map(source => source + 'Settings'));
  for (const entry of sources) {
    if (entry.source === 'policySettings') continue;
    if (entry.source === 'flagSettings') {
      flags.push(entry.settings);
      compare(entry.settings);
      continue;
    }
    if (typeof entry.source !== 'string' || !pending.delete(entry.source) || !control?.matchesLayer?.(entry.source, entry.settings)) {
      throw new ControlError('mismatch', phase, 'settingSources');
    }
  }
  if (pending.size) throw new ControlError('incomplete', phase, 'settingSources');
  if (control && phase !== 'discover') verifyRuntimeSettings(control, settings, flags, phase);
}

// This is the masking pass immediately before the queue push, independent of the opening read.
// A later response cannot retroactively supply the required startup proof.
export async function verifyClaudeCodeSettingsAtInput(
  control: ClaudeCodeControlRuntime, settings: unknown, query: Query, signal: AbortSignal,
) {
  verifyClaudeCodeSources(settings, 'send', control);
  const applied = nativeRecord(nativeRecord(settings).applied);
  const expected = control.selection.effort;
  const previous = control.observer.receipt().observations.find(event => event.kind === 'reported'
    && event.field === 'effort' && event.source === 'settings');
  if (previous?.kind === 'reported' && !Object.hasOwn(applied, 'effort')) throw new ControlError('incomplete', 'send', 'effort');
  if (Object.hasOwn(applied, 'effort') && ((expected !== undefined && expected !== applied.effort)
    || (previous?.kind === 'reported' && previous.value !== applied.effort))) throw new ControlError('stale', 'send', 'effort');
  // A late contradiction can veto a choice even if the optional opening read was unavailable.
  const recheckRules = control.selection.allowedTools !== undefined || control.selection.disallowedTools !== undefined;
  const recheckHooks = control.approvedSources?.settings?.hooks && control.observer.receipt().observations.some(row =>
    row.kind === 'reported' && row.field === 'hooks');
  if (control.selection.sandbox || recheckRules || recheckHooks) {
    const scope = createAbortScope({ callerSignal: signal, deadline: new Date(Date.now() + 5_000) });
    try {
      const [dialog, rules, hooks] = await Promise.all([
        control.selection.sandbox ? read(query, 'getSandboxDialog', scope.signal) : undefined,
        recheckRules ? read(query, 'listPermissionRules', scope.signal) : undefined,
        recheckHooks ? read(query, 'getHooksListing', scope.signal) : undefined,
      ]);
      signal.throwIfAborted();
      control.check();
      if (control.selection.sandbox) verifySandboxDialog(control, dialog, 'send');
      if (recheckRules) verifyClaudeCodeToolRules(control, rules, 'send');
      if (recheckHooks && hooksCount(control, hooks, settings) === undefined) throw new ControlError('stale', 'send', 'hooks');
    } finally {
      scope.dispose();
    }
  }
}

async function readStartup(control: ClaudeCodeControlRuntime, query: Query, settings: unknown, stop: AbortSignal, timeout: number) {
  const scope = createAbortScope({ callerSignal: stop, deadline: new Date(Date.now() + timeout) });
  try {
    const [hooks, rules, context, dialog] = await Promise.all([
      read(query, 'getHooksListing', scope.signal),
      read(query, 'listPermissionRules', scope.signal), read(query, 'getContextUsage', scope.signal),
      control.selection.sandbox ? read(query, 'getSandboxDialog', scope.signal) : undefined,
    ]);
    stop.throwIfAborted();
    control.check();
    const { observer } = control;
    const applied = nativeRecord(nativeRecord(settings).applied);
    if (Object.hasOwn(applied, 'effort')) {
      if (applied.effort === null || isClaudeCodeControlEffort(applied.effort)) observer.reported('effort', 'settings', applied.effort);
      else observer.conflict('effort', 'settings');
    }
    const listed = hooksCount(control, hooks, settings);
    if (listed !== undefined) observer.reported('hooks', 'getHooksListing', { count: listed });
    verifyClaudeCodeToolRules(control, rules, 'open');
    const { apiUsage, model } = nativeRecord(context);
    // Context occupancy includes the system prompt and tools. Only the last
    // API response's output tokens establish prior assistant output here.
    if (nativeCount(nativeRecord(apiUsage).output_tokens)) {
      observer.invalidate(controlReason('mismatch', 'observe'));
      throw new ControlError('mismatch', 'open');
    }
    verifyContextModel(control, model);
    verifyCompactionContext(control, context);
    if (control.selection.sandbox) verifySandboxDialog(control, dialog, 'open');
  } finally {
    scope.dispose();
  }
}

export async function verifyClaudeCodeStartup(
  control: ClaudeCodeControlRuntime, connection: Pick<ClaudeCodeNativeConnection, 'initialization'> & { query: Query },
  settings: unknown, stop: AbortSignal, timeout = 5_000, permissionModes = control.menu.permissionModes,
): Promise<void> {
  control.check();
  verifyClaudeCodeSources(settings, 'open', control);
  const { initialization, query } = connection;
  const { raw } = initialization;
  const { menu, selection, observer } = control;
  if (raw.claude_code_version !== control.executableVersion) throw new ControlError('stale', 'open');
  control.checkAccount(raw.account);
  const models = Object.hasOwn(raw, 'models') ? raw.models : await read(query, 'supportedModels', stop);
  stop.throwIfAborted();
  control.check();
  const fresh = readClaudeCodeControlMenu(models, permissionModes, menu.sourcePolicy, menu.launchOptions);
  if (!isDeepStrictEqual(fresh, menu)) throw new ControlError('stale', 'open', 'model');

  const mode = raw.current_permission_mode;
  if (isClaudeCodeControlMode(mode)) observer.reported('permissionMode', 'initialize', mode);
  else if (mode !== undefined) observer.conflict('permissionMode', 'initialize');
  else if (claudeCodeNeedsPermissionMode(selection)) {
    throw new ControlError('incomplete', 'open', 'permissionMode');
  }
  if (claudeCodeModeConflict(selection, mode)) throw new ControlError('mismatch', 'open', 'permissionMode');
  if (typeof raw.hooks_applied === 'boolean') observer.reported('hooksApplied', 'initialize', raw.hooks_applied);
  else if (raw.hooks_applied !== undefined) observer.conflict('hooksApplied', 'initialize');

  if (selection.plugins && raw.plugins_applied !== true) throw new ControlError('mismatch', 'open', 'pluginsApplied');
  if (selection.sandbox && Object.hasOwn(raw, 'sandbox_enabled')) {
    if (typeof raw.sandbox_enabled !== 'boolean') throw new ControlError('invalid', 'open', 'sandboxEnabled');
    observer.reported('sandboxEnabled', 'initialize', raw.sandbox_enabled);
    if (!raw.sandbox_enabled) throw new ControlError('mismatch', 'open', 'sandboxEnabled');
  }
  const fast = raw.fast_mode_state;
  if (fast === 'off' || fast === 'on' || fast === 'cooldown') observer.reported('fastModeState', 'initialize', fast);
  else if (fast !== undefined) observer.conflict('fastModeState', 'initialize');
  if (conflictsWithClaudeCodeFastMode(selection.fastMode, fast)) throw new ControlError('mismatch', 'open', 'fastMode');

  await readStartup(control, query, settings, stop, timeout);
  const receipt = observer.receipt();
  if (receipt.overflow) throw new ControlError('incomplete', 'open');
  for (const field of receipt.fields) {
    if (field.outcome === 'mismatch') throw new ControlError('mismatch', 'open', field.field);
    if (field.required && !receipt.observations.some(entry => entry.kind === 'reported'
      && entry.timing === 'before_input' && entry.field === field.field)) throw new ControlError('incomplete', 'open', field.field);
  }
  control.check();
}
