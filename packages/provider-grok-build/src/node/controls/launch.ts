// ------------------------------------------------------------------------------------------------
//                launch.ts - Instance-scoped Grok executable and source evidence for new sessions
// ------------------------------------------------------------------------------------------------

import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { containsHostSensitiveMaterial, ControlError } from '@agen-ai/provider-kit';

import {
  isGrokBuildControlPermissionMode, type GrokBuildControlPermissionMode, type GrokBuildDenyRule,
  type GrokBuildLaunchOption, type GrokBuildToolId,
} from '../../controlTypes.js';
import { resolveGrokBuildBinaryPath } from '../binary.js';
import { grokBuildOptions, listedGrokBuildValues } from './help.js';
import type { GrokBuildNativeRuntimeOptions } from '../nativeContracts.js';
import { readGrokBuildControlProbe } from '../processProbe.js';
import { grokBuildControlVersion } from '../version.js';
import {
  bindApprovedGrokBuildSettings, grokBuildSettingsPaths, snapshotGrokBuildSettings, type GrokBuildApprovedSettings,
} from './approvedSettings.js';
import { grokBuildLaunchOptionsFromHelp } from './launchOptions.js';
import { bindSourceRegistry } from './sourceRegistry.js';
import { checkSandboxSources, type GrokBuildSandboxGrant } from './sandbox.js';
import { bindInstructions } from './instructions.js';
import { grokDiscoveryUpdateGrant, grokIsolatedUpdateFlag } from './updatePolicy.js';

export interface GrokBuildControlLaunch {
  readonly version: string;
  readonly build: string;
  readonly publicVersion?: string;
  readonly channel: string;
  readonly platform: string;
  readonly permissionModes: readonly GrokBuildControlPermissionMode[];
  readonly launchOptions: readonly GrokBuildLaunchOption[];
  readonly toolIds: readonly GrokBuildToolId[];
  readonly includedToolIds?: readonly GrokBuildToolId[];
  readonly denyRules: readonly GrokBuildDenyRule[];
  readonly autoCompactThresholdPercent?: number;
  readonly webSettings?: 'registered';
  readonly nativeSources?: 'registered';
  readonly verifySources?: ReturnType<typeof bindSourceRegistry>;
  readonly beginInstructions?: ReturnType<typeof bindInstructions>['begin'];
  readonly noAutoUpdate?: true;
  readonly sandbox?: GrokBuildSandboxGrant;
  readonly command: string;
  readonly check: (native?: GrokBuildNativeRuntimeOptions, cwd?: string) => void;
}

/** Only the materializer can activate an approved selection. Other readers need immutable evidence. */
export interface DiscoveredGrokBuildLaunch extends GrokBuildControlLaunch {
  readonly activateThreshold: (selection: number) => void;
}

function permissionModes(options: ReturnType<typeof grokBuildOptions>): readonly GrokBuildControlPermissionMode[] {
  const mode = options.get('--permission-mode');
  if (!mode || !/^--permission-mode <[A-Z_]+>(?: |$)/u.test(mode.declaration)) return [];
  return (listedGrokBuildValues(mode.block) ?? []).filter(isGrokBuildControlPermissionMode);
}

function identity(path: string, directory: boolean) {
  const real = realpathSync.native(path);
  const stat = statSync(real, { bigint: true });
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new ControlError('invalid', 'discover');
  // Directories can receive logs and session state. Files also need an in-place update fence.
  return { real, dev: stat.dev, ino: stat.ino, ...(!directory ? { changed: stat.ctimeNs, size: stat.size } : {}) };
}

function sources(cwd: string, home: string, grokHome: string) {
  const { profile, policy, projects } = grokBuildSettingsPaths(cwd, home, grokHome);
  const paths = new Set([profile, ...policy, ...projects]);
  return [...paths].map(path => lstatSync(path, { throwIfNoEntry: false }) && identity(path, false));
}

function capture(native: GrokBuildNativeRuntimeOptions, cwd: string, approved?: GrokBuildApprovedSettings) {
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
    grokHome: identity(grokHome, true), env: { ...env },
    // Without an application grant, retain the existing metadata-only reader for inherited settings.
    inherited: approved ? [] : sources(cwd, home, grokHome),
    clientInfo: { ...clientInfo }, authMode, inheritedAuth, processFactory,
  };
}

function bindLaunch(native: GrokBuildNativeRuntimeOptions, cwd: string, grant?: GrokBuildApprovedSettings, isolated = false) {
  // An isolated launch without a settings grant permits only empty sources.
  const approved = grant ?? (isolated ? {} : undefined);
  let baseline: ReturnType<typeof capture>;
  let settings: ReturnType<typeof bindApprovedGrokBuildSettings> | undefined;
  try {
    baseline = capture(native, cwd, approved);
    if (approved) settings = bindApprovedGrokBuildSettings(cwd, native.env.HOME!, native.env.GROK_HOME!, approved, isolated);
  } catch (error) {
    if (error instanceof ControlError) throw error;
    throw new ControlError('unavailable', 'discover');
  }
  function check(current = native, directory = cwd, phase: 'open' | 'discover' = 'open') {
    try {
      if (isDeepStrictEqual(capture(current, directory, approved), baseline)) {
        settings?.check();
        return;
      }
    } catch {
      // Do not surface paths or file system errors.
    }
    throw new ControlError('stale', phase);
  }
  function activateThreshold(selection: number) {
    if (!settings || !Object.is(selection, approved?.profile?.autoCompactThresholdPercent)) {
      throw new ControlError('denied', 'open', 'autoCompactThresholdPercent');
    }
    check();
    try { settings.activate(selection); }
    catch { throw new ControlError('stale', 'open', 'autoCompactThresholdPercent'); }
    check();
  }
  return { command: baseline.command, clean: baseline.inherited.every(file => !file || file.size === 0n), check, activateThreshold };
}

/** The discovery lease ends before an approved fresh session may project a threshold. */
export async function readGrokBuildControlLaunch(input: {
  readonly native: GrokBuildNativeRuntimeOptions;
  readonly cwd: string;
  readonly probeEnv: Readonly<Record<string, string>>;
  readonly approvedSettings?: GrokBuildApprovedSettings;
  readonly noAutoUpdate?: true;
  readonly sandbox?: GrokBuildSandboxGrant;
  readonly signal: AbortSignal;
  readonly check: () => void;
}): Promise<DiscoveredGrokBuildLaunch> {
  input.signal.throwIfAborted();
  input.check();
  const { native, cwd, sandbox } = input;
  if (sandbox && (process.platform !== 'darwin' && process.platform !== 'linux' || native.stderr === 'inherit')) {
    throw new ControlError('unsupported', 'discover', 'sandboxProfile');
  }
  const probeEnv = Object.freeze({ ...input.probeEnv });
  const expected = { ...native.env };
  delete expected.XAI_API_KEY;
  if (native.inheritedAuth || native.authMode === 'auth_provider'
    || (native.authMode === 'api_key' ? !native.env.XAI_API_KEY : native.env.XAI_API_KEY !== undefined)
    || probeEnv.GROK_AUTH_PROVIDER_COMMAND !== undefined || !isDeepStrictEqual(probeEnv, expected)) {
    throw new ControlError('denied', 'discover');
  }
  const approved = snapshotGrokBuildSettings(input);
  const noAutoUpdate = grokDiscoveryUpdateGrant(input);
  const grant = noAutoUpdate ? { noAutoUpdate } : {};
  const web = approved?.profile?.webSettings;
  const registrations = approved?.profile?.nativeSources;
  const instructionFiles = approved?.profile?.instructionFiles;
  const bound = bindLaunch(native, cwd, approved, !!(noAutoUpdate || web || instructionFiles || registrations || sandbox));
  const { command, clean, activateThreshold } = bound;
  const rules = instructionFiles && bindInstructions(instructionFiles, cwd, native.env.HOME!, native.env.GROK_HOME!);
  const check: typeof bound.check = (...args) => {
    bound.check(...args);
    if (sandbox) checkSandboxSources(cwd, native.env.HOME!, native.env.GROK_HOME!, args[2]);
    rules?.check();
  };
  const threshold = approved?.profile?.autoCompactThresholdPercent;
  const probe = { ...grant, native, command, cwd, probeEnv, signal: input.signal, check() {
    input.check();
    check(native, cwd, 'discover');
  } };
  const version = grokBuildControlVersion(await readGrokBuildControlProbe(probe, ['--version']));
  if (!version || Object.values(version).some(value => containsHostSensitiveMaterial(value)
    || (native.credentialGuard && native.credentialGuard.redact(value) !== value))) throw new ControlError('incomplete', 'discover');
  const flag = noAutoUpdate ? grokIsolatedUpdateFlag : undefined;
  const root = grokBuildOptions(await readGrokBuildControlProbe(probe, ['--help']), flag);
  if (flag && !root.size) throw new ControlError('unsupported', 'discover', 'noAutoUpdate');
  if (sandbox) {
    const entry = root.get('--sandbox');
    const profiles = entry && listedGrokBuildValues(entry.block);
    if (entry?.declaration !== '--sandbox <PROFILE>' || (profiles && !profiles.includes(sandbox.profile))) {
      throw new ControlError('unsupported', 'discover', 'sandboxProfile');
    }
  }
  const agent = grokBuildOptions(await readGrokBuildControlProbe(probe, ['agent', '--help']), flag);
  if (flag && !agent.size) throw new ControlError('unsupported', 'discover', 'noAutoUpdate');
  if (agent.get('--no-leader')?.declaration !== '--no-leader') throw new ControlError('unsupported', 'discover');
  return Object.freeze({
    ...version, ...grant, ...(sandbox && { sandbox }), command, check, activateThreshold,
    permissionModes: Object.freeze(clean ? permissionModes(root) : []),
    ...grokBuildLaunchOptionsFromHelp(clean ? root : new Map()),
    ...(web && { webSettings: 'registered' as const }),
    ...(registrations && {
      nativeSources: 'registered' as const, verifySources: bindSourceRegistry(registrations, native.env.HOME!, cwd, native.env.GROK_HOME!),
    }),
    ...(rules && { beginInstructions: rules.begin }),
    ...(threshold !== undefined && { autoCompactThresholdPercent: threshold }),
  });
}
