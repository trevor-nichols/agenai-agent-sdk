// ------------------------------------------------------------------------------------------------
//                launch.ts - Native Grok executable and ACP process arguments
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';
import type { StartGrokBuildProcessInput } from '../processContracts.js';
import { resolveGrokBuildBinaryPath } from './binary.js';
import type { GrokBuildControlLaunch } from './controls/launch.js';
import { GrokBuildNativeRuntimeError, type GrokBuildNativeRuntimeOptions } from './nativeContracts.js';

export function createGrokBuildLaunch(options: GrokBuildNativeRuntimeOptions, permissionMode: string | undefined,
  cwd: string, control?: GrokBuildControlLaunch): StartGrokBuildProcessInput {
  control?.check(options, cwd);
  const command = control?.command ?? resolveGrokBuildBinaryPath({ binaryPath: options.binaryPath, env: options.env });
  if (!command) throw new GrokBuildNativeRuntimeError('grok_build_binary_not_found');
  if (control && permissionMode !== undefined && !control.permissionModes.some(mode => mode === permissionMode)) {
    throw new ControlError('unsupported', 'open', 'permissionMode');
  }
  const flags = permissionMode === undefined ? [] : ['--permission-mode', permissionMode];
  const args = control ? Object.freeze([...flags, 'agent', '--no-leader', 'stdio']) : [...flags, 'agent', 'stdio'];
  return Object.freeze({
    command, args, cwd, env: control ? Object.freeze({ ...options.env }) : options.env, stderr: options.stderr,
    terminationGraceMs: options.limits?.terminationGraceMs,
  });
}
