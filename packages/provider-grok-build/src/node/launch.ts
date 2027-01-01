// ------------------------------------------------------------------------------------------------
//                launch.ts - Native Grok executable and ACP process arguments
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';
import type { GrokBuildControlSelection, GrokBuildLaunchOption } from '../controlTypes.js';
import type { StartGrokBuildProcessInput } from '../processContracts.js';
import { resolveGrokBuildBinaryPath } from './binary.js';
import type { GrokBuildControlLaunch } from './controls/launch.js';
import { grokControlledProcessArgs } from './controls/updatePolicy.js';
import { grokBuildControlledArguments } from './controls/launchOptions.js';
import { GrokBuildNativeRuntimeError, type GrokBuildNativeRuntimeOptions } from './nativeContracts.js';

export function createGrokBuildLaunch(options: GrokBuildNativeRuntimeOptions, permissionMode: string | undefined,
  cwd: string, control?: GrokBuildControlLaunch,
  selection?: Pick<GrokBuildControlSelection, GrokBuildLaunchOption | 'noAutoUpdate' | 'sandboxProfile'>): StartGrokBuildProcessInput {
  control?.check(options, cwd);
  const command = control?.command ?? resolveGrokBuildBinaryPath({ binaryPath: options.binaryPath, env: options.env });
  if (!command) throw new GrokBuildNativeRuntimeError('grok_build_binary_not_found');
  if (!control && selection !== undefined) throw new ControlError('denied', 'open');
  if (control && selection && selection.noAutoUpdate !== control.noAutoUpdate) {
    throw new ControlError('stale', 'open', 'noAutoUpdate');
  }
  if (control && selection && selection.sandboxProfile !== control.sandbox?.profile) {
    throw new ControlError('stale', 'open', 'sandboxProfile');
  }
  const sandbox = control?.sandbox ? ['--sandbox', control.sandbox.profile] : [];
  const flags = control ? grokBuildControlledArguments(control, permissionMode, selection)
    : permissionMode === undefined ? [] : ['--permission-mode', permissionMode];
  const args = control ? grokControlledProcessArgs(control, [...flags, ...sandbox, 'agent', '--no-leader', 'stdio'])
    : [...flags, 'agent', 'stdio'];
  return Object.freeze({
    command, args, cwd, env: control ? Object.freeze({ ...options.env }) : options.env, stderr: options.stderr,
    terminationGraceMs: options.limits?.terminationGraceMs,
  });
}
