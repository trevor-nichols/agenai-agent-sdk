// ------------------------------------------------------------------------------------------------
//                index.ts - The OpenCode provider driver for Node.js - Dependencies: provider kit
// ------------------------------------------------------------------------------------------------

export { createOpenCodeProviderDriver } from './driver.js';
export { OpenCodeConfigurationError } from './instanceConfiguration.js';
export { OPENCODE_RECORDED_EVENT_RELEASE } from '../recordedRelease.js';
export type { OpenCodeProviderLimits, OpenCodeProviderOptions } from './options.js';
export type { OpenCodeDiagnostic, OpenCodeDiagnosticSink } from './diagnostics.js';
export type { OpenCodeSessionMarker } from './materializationRuntime.js';
export type { OpenCodeProcessSpawner } from './nativeServer.js';
