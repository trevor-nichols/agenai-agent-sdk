// ------------------------------------------------------------------------------------------------
//                toolRules.ts - Private Claude permission listing and exact launch rule readback
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';

import { isNativeRecord, nativeRecord, type NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeControlRuntime } from './runtime.js';

const fields = ['allowedTools', 'disallowedTools'] as const;
const source = 'listPermissionRules';
const origins = new Set([
  'userSettings', 'projectSettings', 'localSettings', 'flagSettings', 'policySettings', 'cliArg',
  'command', 'session', 'mcpMount', 'toolsNarrowing', 'mcpServerPolicy', 'hostCredential',
]);

function list(value: unknown): value is NativeRecord[] {
  return Array.isArray(value) && value.length <= 4096 && Array.from(value).every(isNativeRecord);
}

function listing(value: unknown, workingDirectory: string, phase: 'open' | 'send') {
  const report = nativeRecord(value);
  const state = 'state' in report ? nativeRecord(report.state) : report;
  const { rules, withheld, errors, managedOnly, workspaceDirectories, originalCwd } = state;
  if (typeof originalCwd === 'string' && originalCwd.trim() && originalCwd !== workingDirectory) {
    throw new ControlError('mismatch', phase, 'permissionRules');
  }
  if (Array.isArray(rules) && rules.length > 4096) throw new ControlError('incomplete', phase, 'permissionRules');
  // A skipped settings file prevents confirmation but cannot erase a visible command-line grant.
  const cli = Array.isArray(rules) ? rules.filter(isNativeRecord).filter(row => row.source === 'cliArg') : [];
  if (originalCwd !== workingDirectory || state.truncated !== undefined || report.truncated !== undefined
    || ('state' in report && (report.withheld !== undefined || report.errors !== undefined))
    || (withheld !== undefined && withheld !== false) || (errors !== undefined && (!Array.isArray(errors) || errors.length))
    || typeof managedOnly !== 'boolean' || !list(workspaceDirectories)
    || !workspaceDirectories.every(row => typeof row.path === 'string' && row.path && typeof row.source === 'string' && row.source)
    || !list(rules) || !rules.every(row => typeof row.rule === 'string' && row.rule.trim() && !row.rule.includes('(withheld)')
      && typeof row.source === 'string' && origins.has(row.source)
      && (row.behavior === 'ask' || row.behavior === 'allow' || row.behavior === 'deny')
      && (row.editability === 'readonly' || row.editability === 'persistent' || row.editability === 'session')
      && (row.notInEffect === undefined || typeof row.notInEffect === 'boolean'))) return { cli };
  return { cli, count: rules.length, managedOnly };
}

/** The original order is part of the approved argument. Listing order is independent.
 * An identical settings rule cannot stand in for a command-line rule. No private row,
 * description, path, or additional rule is copied into a portable receipt. */
export function verifyClaudeCodeToolRules(
  { selection, workingDirectory, observer }: ClaudeCodeControlRuntime, value: unknown, phase: 'open' | 'send',
) {
  const { cli, count, managedOnly } = listing(value, workingDirectory, phase);
  const matched = new Set<typeof fields[number]>();
  function mismatch(field: typeof fields[number]): never {
    if (phase === 'open') {
      observer.conflict('permissionRules', source);
      if (selection[field]?.length) observer.conflict(field, source);
    }
    throw new ControlError('mismatch', phase, field);
  }

  // Check every contradiction before publishing any match, including when another row
  // or the surrounding report is incomplete. Only cliArg grants belong to this launch.
  for (const field of fields) {
    const requested = selection[field];
    if (!requested?.length) continue;
    const behavior = field === 'allowedTools' ? 'allow' : 'deny';
    let complete = true;
    for (const name of requested) {
      const rows = cli.filter(row => row.rule === name);
      const [row] = rows;
      if (!row) {
        complete = false;
        continue;
      }
      if (rows.length !== 1 || row.behavior !== behavior || row.notInEffect || row.editability !== 'session') mismatch(field);
    }
    if (complete) matched.add(field);
  }
  if (cli.some(row => row.behavior === 'allow' && row.notInEffect !== true
    && (typeof row.rule !== 'string' || !selection.allowedTools?.includes(row.rule)))) mismatch('allowedTools');

  if (phase === 'open' && count !== undefined) observer.reported('permissionRules', source, { count });
  for (const field of fields) {
    const requested = selection[field];
    if (!requested?.length) continue;
    const previous = phase === 'send' && observer.receipt().fields.some(row => row.field === field && row.outcome === 'matched');
    if (count === undefined || managedOnly) {
      if (previous) throw new ControlError('incomplete', phase, field);
      continue;
    }
    if (previous && !matched.has(field)) throw new ControlError('stale', phase, field);
    if (phase === 'open' && matched.has(field)) observer.reported(field, source, requested);
  }
}
