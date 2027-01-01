// ------------------------------------------------------------------------------------------------
//                sessionMaterializer.ts - Workspace, source and additive native plugin paths
// ------------------------------------------------------------------------------------------------

import { isAbsolute } from 'node:path';
import type { AgentSessionBranchSource } from '@agen-ai/agent-protocol';
import type { GrokBuildControlRuntime } from './controls/runtime.js';
import type { GrokBuildProviderOptions } from '../options.js';
import { createGrokBuildNativeRuntimeFactory } from './nativeRuntime.js';
import type { GrokBuildEnvironmentRuntime } from './environment/runtime.js';
import type { GrokBuildNativeRuntimeOptions, GrokBuildMaterializedSession } from './nativeContracts.js';
import type { GrokBuildSessionSettings, GrokBuildSessionSettingsMemory } from './sessionSettings.js';
import type { GrokBuildEffortOmission } from './effortOmissions.js';

export type { GrokBuildMaterializedSession } from './nativeContracts.js';

export interface GrokBuildSessionMaterializeInput {
  readonly control?: GrokBuildControlRuntime;
  readonly sessionId: string;
  readonly workingDirectory: string;
  readonly providerThreadId: string | null;
  readonly branchSource?: AgentSessionBranchSource;
  readonly openingTrust?: import('./nativeRequests.js').GrokBuildNativeRequestSink;
  readonly onProviderThreadCreated?: (providerThreadId: string) => void;
  readonly settings?: GrokBuildSessionSettings;
  readonly settingsMemory?: GrokBuildSessionSettingsMemory;
  readonly effortOmissions?: GrokBuildEffortOmission[];
  readonly signal: AbortSignal;
}

export type GrokBuildSessionMaterializer = (input: GrokBuildSessionMaterializeInput) => Promise<GrokBuildMaterializedSession>;

export function createGrokBuildSessionMaterializer(options: GrokBuildNativeRuntimeOptions & {
  readonly environment: GrokBuildEnvironmentRuntime;
  readonly additionalPluginDirectories?: GrokBuildProviderOptions['additionalPluginDirectories'];
}): GrokBuildSessionMaterializer {
  const open = createGrokBuildNativeRuntimeFactory(options);
  return async (input) => {
    input.signal.throwIfAborted();
    if (!isAbsolute(input.workingDirectory)) throw new TypeError('Grok Build requires an absolute working directory.');
    const source = await options.environment.refresh(input.signal);
    const signal = AbortSignal.any([input.signal, source.signal]);
    const pluginDirs = await options.additionalPluginDirectories?.({
      sessionId: input.sessionId,
      workingDirectory: input.workingDirectory,
      providerConversationId: input.providerThreadId,
      signal,
    }) ?? [];
    signal.throwIfAborted();
    if (pluginDirs.some((directory) => typeof directory !== 'string' || !isAbsolute(directory) || directory.includes('\0'))) {
      throw new TypeError('Grok Build plugin directories must be absolute paths.');
    }
    return open({ ...input, source, pluginDirs, signal, revalidateSource: () => options.environment.revalidate(source) });
  };
}
