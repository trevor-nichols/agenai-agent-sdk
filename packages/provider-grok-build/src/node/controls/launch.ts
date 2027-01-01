// ------------------------------------------------------------------------------------------------
//                launch.ts - Instance-scoped Grok executable and source evidence for new sessions
// ------------------------------------------------------------------------------------------------

import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { containsHostSensitiveMaterial, ControlError } from '@agen-ai/provider-kit';

import type { GrokBuildControlPermissionMode } from '../../controlTypes.js';
import { resolveGrokBuildBinaryPath } from '../binary.js';
import { grokBuildPermissionModesFromHelp } from '../effectiveSettings.js';
import type { GrokBuildNativeRuntimeOptions } from '../nativeContracts.js';
import { readGrokBuildControlProbe } from '../processProbe.js';
import { grokBuildControlVersion } from '../version.js';

export interface GrokBuildControlLaunch {
  readonly version: string;
  readonly build: string;
  readonly publicVersion?: string;
  readonly channel: string;
  readonly platform: string;
  readonly permissionModes: readonly GrokBuildControlPermissionMode[];
  readonly command: string;
  readonly check: (native?: GrokBuildNativeRuntimeOptions, cwd?: string) => void;
}

function permissionModes(help: string): readonly GrokBuildControlPermissionMode[] {
  // Never borrow another option's enumeration when a new CLI changes the help layout.
  const rows = help.split(/\r?\n(?=[ \t]*-)/u).map(line => line.trim())
    .filter(line => /^--permission-mode(?:\s|$)/u.test(line));
  if (rows.length !== 1 || !/^--permission-mode[ \t]+<[A-Z_]+>\s/u.test(rows[0]!)) return [];
  const lists = [...rows[0]!.matchAll(/\[possible values:\s*([^\]]+)\]/gu)];
  if (lists.length !== 1) return [];
  const modes = grokBuildPermissionModesFromHelp(rows[0]!);
  if (modes.length !== lists[0]![1]!.split(',').length) return [];
  return modes.filter((mode): mode is GrokBuildControlPermissionMode =>
    mode === 'default' || mode === 'auto' || mode === 'bypassPermissions');
}

function identity(path: string, directory: boolean) {
  const real = realpathSync.native(path);
  const stat = statSync(real, { bigint: true });
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new ControlError('invalid', 'discover');
  // Directories can receive logs and session state. Files also need an in-place update fence.
  return { real, dev: stat.dev, ino: stat.ino, ...(!directory ? { changed: stat.ctimeNs, size: stat.size } : {}) };
}

function sources(cwd: string, home: string, grokHome: string) {
  const paths = new Set<string>([join(grokHome, 'config.toml')]);
  for (const dir of [grokHome, join(home, '.grok'), '/etc/grok']) {
    paths.add(join(dir, 'managed_config.toml'));
    paths.add(join(dir, 'requirements.toml'));
  }
  for (let dir = cwd; ; dir = dirname(dir)) {
    paths.add(join(dir, '.grok', 'config.toml'));
    if (dirname(dir) === dir) break;
  }
  return [...paths].map(path => lstatSync(path, { throwIfNoEntry: false }) && identity(path, false));
}

function capture(native: GrokBuildNativeRuntimeOptions, cwd: string) {
  const { binaryPath, clientInfo, authMode, inheritedAuth, env, processFactory } = native;
  const { HOME: home, GROK_HOME: grokHome } = env;
  if (!binaryPath || !isAbsolute(binaryPath) || !isAbsolute(cwd) || !home || !isAbsolute(home) || !grokHome || !isAbsolute(grokHome)
    || ![clientInfo.name, clientInfo.version].every(value =>
      typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 128 && !/\p{Cc}/u.test(value))) {
    throw new ControlError('invalid', 'discover');
  }
  if (!resolveGrokBuildBinaryPath({ binaryPath })) throw new ControlError('unavailable', 'discover');
  const workspace = identity(cwd, true);
  if (workspace.real !== cwd) throw new ControlError('invalid', 'discover');
  return {
    command: binaryPath, executable: identity(binaryPath, false), cwd, workspace, home: identity(home, true),
    grokHome: identity(grokHome, true), settings: sources(cwd, home, grokHome), env: { ...env },
    clientInfo: { ...clientInfo }, authMode, inheritedAuth, processFactory,
  };
}

function bindLaunch(native: GrokBuildNativeRuntimeOptions, cwd: string) {
  let baseline: ReturnType<typeof capture>;
  try { baseline = capture(native, cwd); }
  catch (error) {
    if (error instanceof ControlError) throw error;
    throw new ControlError('unavailable', 'discover');
  }
  function check(current = native, directory = cwd, phase: 'open' | 'discover' = 'open') {
    try {
      if (isDeepStrictEqual(capture(current, directory), baseline)) return;
    } catch {
      // Do not surface paths or file system errors.
    }
    throw new ControlError('stale', phase);
  }
  return { command: baseline.command, clean: baseline.settings.every(file => !file || file.size === 0n), check };
}

/** Only immutable launch facts and synchronous source checks survive the discovery lease. */
export async function readGrokBuildControlLaunch(input: {
  readonly native: GrokBuildNativeRuntimeOptions;
  readonly cwd: string;
  readonly probeEnv: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly check: () => void;
}): Promise<GrokBuildControlLaunch> {
  input.signal.throwIfAborted();
  input.check();
  const { native, cwd } = input;
  const probeEnv = Object.freeze({ ...input.probeEnv });
  const expected = { ...native.env };
  delete expected.XAI_API_KEY;
  if (native.inheritedAuth || native.authMode === 'auth_provider'
    || (native.authMode === 'api_key' ? !native.env.XAI_API_KEY : native.env.XAI_API_KEY !== undefined)
    || probeEnv.GROK_AUTH_PROVIDER_COMMAND !== undefined || !isDeepStrictEqual(probeEnv, expected)) {
    throw new ControlError('denied', 'discover');
  }
  const { command, clean, check } = bindLaunch(native, cwd);
  const probe = { native, command, cwd, probeEnv, signal: input.signal, check() {
    input.check();
    check(native, cwd, 'discover');
  } };
  const version = grokBuildControlVersion(await readGrokBuildControlProbe(probe, ['--version']));
  if (!version || Object.values(version).some(value => containsHostSensitiveMaterial(value)
    || (native.credentialGuard && native.credentialGuard.redact(value) !== value))) throw new ControlError('incomplete', 'discover');
  const root = await readGrokBuildControlProbe(probe, ['--help']);
  const agent = await readGrokBuildControlProbe(probe, ['agent', '--help']);
  if (!/^[ \t]*--no-leader[ \t]*\r?$/mu.test(agent)) throw new ControlError('unsupported', 'discover');
  return Object.freeze({ ...version, command, permissionModes: Object.freeze(clean ? permissionModes(root) : []), check });
}
