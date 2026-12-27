// ------------------------------------------------------------------------------------------------
//                version.ts - Require the version marker before relying on optional driver settings
// ------------------------------------------------------------------------------------------------

import { CODEX_VERIFICATION_VERSION, createCodexProviderDriver } from '@agen-ai/provider-codex/node';

if (CODEX_VERIFICATION_VERSION !== 1) throw new Error('Unsupported Codex verification contract.');
export const ordinary = createCodexProviderDriver({
  credentialDiscovery: 'declared-only', apiKeyDelivery: 'stdio-only', turnSelectionEvidence: true,
});
