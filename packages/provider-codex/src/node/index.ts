// ------------------------------------------------------------------------------------------------
//                index.ts - Codex provider driver for Node.js
// ------------------------------------------------------------------------------------------------

/** Supports verified admission and v1 turn selection evidence. */
export const CODEX_VERIFICATION_VERSION = 1 as const;

export { createCodexControlledProvider } from './controls/provider.js';
export type { CodexControlledProvider, CodexControlledProviderOptions } from './controls/provider.js';
export { createVerifiedCodexProvider } from './verification/discovery.js';
export type {
  CodexAccountBinding, CodexApproval, CodexApprovalScope, CodexDiscovery, CodexDiscoveryInput, CodexDiscoveryReason,
  VerifiedCodexProvider, VerifiedCodexProviderOptions,
} from './verification/types.js';
export { createCodexProviderDriver } from './driver.js';
export type {
  CodexAppServerProcess,
  CodexAppServerProcessSpawner,
  CodexAppServerProcessSpawnOptions,
  CodexProviderDiagnostic,
  CodexProviderOptions,
} from './options.js';
export { prepareCodexGuest } from './prepareGuest.js';
export { CodexGuestError, runCodexGuest } from './guestHost/index.js';
export type { CodexGuestOptions, CodexDeviceChallenge } from './guestHost/index.js';
