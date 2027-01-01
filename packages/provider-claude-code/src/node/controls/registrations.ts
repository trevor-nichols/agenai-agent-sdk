// ------------------------------------------------------------------------------------------------
//                registrations.ts - Private, host-approved Claude source registrations and lease
// ------------------------------------------------------------------------------------------------

import { basename, isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { containsHostSensitiveMaterial, containsHostUrlCredentialMaterial, ControlError } from '@agen-ai/provider-kit';
import { snapshotControlData } from '@agen-ai/provider-kit/node';
import { z } from 'zod/v4';

import type { ClaudeCodeControlSourcePolicy } from '../../controlTypes.js';
import { passiveClaudeSettings } from './registrationContent.js';
import { captureClaudeCodeSources, type ClaudeCodeSourcePaths } from './registrationPaths.js';
import type { ClaudeCodeApprovedSources } from './registrationTypes.js';
import { isClaudeCodeSourcePolicy } from './sourcePolicy.js';

function safeText(value: string) {
  return value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value)
    && !containsHostSensitiveMaterial(value) && !containsHostUrlCredentialMaterial(value);
}

const path = z.string().min(1).max(4096).refine(value =>
  safeText(value) && isAbsolute(value) && resolve(value) === value && !value.includes('${'));
const executable = path.refine(value => !/[;&|`$<>]/u.test(value)
  && !/^(?:env|sh|bash|dash|zsh|ksh|fish|powershell|pwsh|cmd)(?:\.exe)?$/iu.test(basename(value)));
// Claude runs a command through a shell when args is absent. Even a no-argument hook must opt into exec form.
const args = z.array(z.string().max(4096).refine(value => safeText(value) && !value.includes('${')))
  .max(128).refine(values => !containsHostSensitiveMaterial(values.join(' ')));
const command = z.strictObject({ type: z.literal('command'), command: executable, args });
const groups = z.array(z.strictObject({
  matcher: z.string().max(256).refine(safeText).optional(), hooks: z.array(command).min(1).max(32),
})).min(1).max(32);
const hooks = z.strictObject({
  SessionStart: groups.optional(), PreToolUse: groups.optional(), PostToolUse: groups.optional(),
  Stop: groups.optional(), UserPromptSubmit: groups.optional(),
}).refine(value => Object.keys(value).length > 0);
const settings = z.strictObject({
  ...passiveClaudeSettings, hooks: hooks.optional(), disableAllHooks: z.boolean().optional(),
}).refine(value => Object.keys(value).length > 0 && !(value.disableAllHooks && value.hooks));
const server = z.strictObject({ type: z.literal('stdio'), command: executable, args });
const servers = z.record(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u).refine(safeText), server)
  .refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= 64);
const hash = z.string().regex(/^[0-9a-f]{64}$/u);
const settingFiles = z.strictObject({ user: hash.optional(), project: hash.optional(), local: hash.optional() });
const registrations = z.strictObject({
  settingFiles: settingFiles.optional(), settings: settings.optional(), mcpServers: servers.optional(),
  plugins: z.array(path).min(1).max(32).refine(paths => new Set(paths).size === paths.length).optional(),
  autoMemoryDirectory: path.optional(), plansDirectory: path.optional(),
});

function aligned(sources: ClaudeCodeApprovedSources, policy: ClaudeCodeControlSourcePolicy) {
  const files = sources.settingFiles;
  if (files === undefined ? policy.settingSources.length > 0
    : policy.settingSources.length === 0 || Object.keys(files).length !== policy.settingSources.length
      || !policy.settingSources.every(layer => Object.hasOwn(files, layer))) return false;
  if (Object.hasOwn(sources, 'settings') !== (policy.inlineSettings === 'registered')) return false;
  return (['mcpServers', 'plugins', 'autoMemoryDirectory', 'plansDirectory'] as const)
    .every(key => Object.hasOwn(sources, key) === (policy[key] === 'registered'));
}

/** Validate before any file or executable access. Only the host can supply the private values. */
export function snapshotClaudeCodeSources(
  input: { readonly approvedSources?: ClaudeCodeApprovedSources }, policy: ClaudeCodeControlSourcePolicy,
  route: 'api-key' | 'harness-login',
): ClaudeCodeApprovedSources | undefined {
  try {
    const selected = snapshotControlData(policy);
    if (!isClaudeCodeSourcePolicy(selected) || (route !== 'api-key' && route !== 'harness-login')
      || (route === 'api-key' && selected.settingSources.length > 0)) throw new TypeError();
    if (!('approvedSources' in input) && aligned({}, selected)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(input, 'approvedSources');
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new TypeError();
    const sources: ClaudeCodeApprovedSources = snapshotControlData(descriptor.value);
    if (!registrations.safeParse(sources).success || !Object.keys(sources).length || !aligned(sources, selected)) throw new TypeError();
    return sources;
  } catch {
    // Input errors can contain registration values, secret-bearing keys, or private filesystem paths.
    throw new TypeError('Invalid Claude Code source registration for the selected policy and credential route.');
  }
}

interface ClaudeCodeSourceBinding {
  (): void;
  readonly matchesLayer: (source: string, value: unknown) => boolean;
}

/** A single discovery owns this snapshot. Never adopt a replacement by taking a fresh baseline. */
export function bindClaudeCodeSources(sources: ClaudeCodeApprovedSources, paths: ClaudeCodeSourcePaths): ClaudeCodeSourceBinding {
  let baseline: ReturnType<typeof captureClaudeCodeSources>;
  let roots: ClaudeCodeSourcePaths;
  try {
    roots = snapshotControlData(paths);
    baseline = captureClaudeCodeSources(sources, roots, true);
  } catch { throw new ControlError('denied', 'discover'); }
  let stale = false;
  function check() {
    try {
      if (!stale && isDeepStrictEqual(captureClaudeCodeSources(sources, roots, false).evidence, baseline.evidence)) return;
    } catch {
      // Never publish private content, paths, or native filesystem failures.
    }
    stale = true;
    throw new ControlError('stale', 'open');
  }
  function matchesLayer(source: string, value: unknown) {
    const approved = baseline.approvedLayers.get(source);
    if (!approved || !value || typeof value !== 'object' || Array.isArray(value)) return false;
    try {
      const reported = snapshotControlData(value);
      if (Object.hasOwn(reported, '$schema')) return isDeepStrictEqual(reported, approved);
      // The native report can omit the optional schema metadata, never a setting or its value.
      const { $schema: _schema, ...settings } = approved;
      return isDeepStrictEqual(reported, settings);
    } catch { return false; }
  }
  return Object.freeze(Object.assign(check, { matchesLayer }));
}
