// ------------------------------------------------------------------------------------------------
//                description.ts - Cursor installation, authentication and default capabilities
// ------------------------------------------------------------------------------------------------

import type { ProviderDescription } from '@agen-ai/provider-kit';
import { createCursorCapabilities } from './capabilities.js';
import { CURSOR_API_KEY_VARIABLES, CURSOR_PROVIDER_KEY, CURSOR_RECORDED_SDK_RELEASE } from './harness.js';

export const CURSOR_PROVIDER_DESCRIPTION: ProviderDescription & {
  readonly platforms: readonly ['darwin', 'linux'];
} = Object.freeze({
  providerKey: CURSOR_PROVIDER_KEY,
  displayName: 'Cursor',
  harness: Object.freeze({
    kind: 'sdk',
    sdkPackage: '@cursor/sdk',
    installation: 'Install @cursor/sdk alongside the provider. It loads in process when an instance materializes. '
      + 'You can also inject an SDK module. The provider detects the release from the SDK export or installed manifest. '
      + 'The recorded SDK releases need Node.js 22.13 or newer. '
      + 'Readiness reports the environment variable the installed SDK would use as authVariable when known.',
  }),
  platforms: Object.freeze(['darwin', 'linux'] as const),
  authentication: Object.freeze({
    apiKey: CURSOR_API_KEY_VARIABLES,
    harnessLogin: Object.freeze([Object.freeze({
      flow: 'browser', label: 'Cursor SDK browser login (Cursor.auth.login(), stored in ~/.cursor/sdk/auth.json)',
    })]),
    external: Object.freeze(['Explicit SDK apiKey option via the provider’s credentials: { apiKey } setting']),
  }),
  recordedRelease: CURSOR_RECORDED_SDK_RELEASE,
  capabilities: createCursorCapabilities(),
});
