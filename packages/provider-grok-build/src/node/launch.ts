// ------------------------------------------------------------------------------------------------
//                launch.ts - Native Grok executable and ACP process arguments
// ------------------------------------------------------------------------------------------------

import type { StartGrokBuildProcessInput } from '../processContracts.js';
import { resolveGrokBuildBinaryPath } from './binary.js';
import { GrokBuildNativeRuntimeError, type GrokBuildNativeRuntimeOptions } from './nativeContracts.js';

export function createGrokBuildLaunch(options: GrokBuildNativeRuntimeOptions, permissionMode: string | undefined, cwd: string): StartGrokBuildProcessInput {
  const command = resolveGrokBuildBinaryPath({ binaryPath: options.binaryPath, env: options.env });
  if (!command) throw new GrokBuildNativeRuntimeError('grok_build_binary_not_found');
  const args = permissionMode === undefined
    ? ['agent', 'stdio']
    : ['--permission-mode', permissionMode, 'agent', 'stdio'];
  return Object.freeze({
    command, args, cwd, env: options.env, stderr: options.stderr,
    terminationGraceMs: options.limits?.terminationGraceMs,
  });
}
