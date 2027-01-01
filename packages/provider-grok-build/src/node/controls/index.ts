// ------------------------------------------------------------------------------------------------
//                index.ts - Controlled Grok Build driver and explicit process inputs
// ------------------------------------------------------------------------------------------------

import { isAbsolute } from 'node:path';
import type { ControlledProvider, ControlOptions } from '@agen-ai/provider-kit';
import { createControlledProvider, snapshotControlData } from '@agen-ai/provider-kit/node';

import { grokBuildControlSchema } from '../../controlReceipt.js';
import type { GrokBuildControlField, GrokBuildControlMenu, GrokBuildControlSelection } from '../../controlTypes.js';
import { GROK_BUILD_PROVIDER_KEY } from '../../identity.js';
import type { GrokBuildProviderOptions } from '../../options.js';
import { grokBuildInstanceOptions } from '../instanceOptions.js';
import { snapshotGrokBuildSettings, type GrokBuildApprovedSettings } from './approvedSettings.js';
import { captureSandbox, type GrokBuildSandboxGrant } from './sandbox.js';
import { grokDiscoveryUpdateGrant } from './updatePolicy.js';
import { createGrokBuildControlSource } from './discovery.js';

export type GrokBuildControlledProvider = ControlledProvider<
  'grok_build', GrokBuildControlMenu, GrokBuildControlSelection, GrokBuildControlField
>;

export type GrokBuildControlledProviderOptions = ControlOptions<'grok_build'>
  & Required<Pick<GrokBuildProviderOptions, 'binaryPath' | 'homePath' | 'clientInfo' | 'env'>>
  & Pick<GrokBuildProviderOptions, 'processFactory' | 'displayPolicy' | 'onDiagnostic' | 'limits'>
  & Readonly<{
    credentials: 'harness-login' | Readonly<{ apiKey: string }>;
    /** Choose before discovery. The default requires a caller-reserved UUID. */
    sessionIdentity?: 'reserved' | 'provider-assigned';
    /** Approve isolated discovery before any probes. Repeat this choice in the one-use Trial selection. */
    noAutoUpdate?: true;
    /** Apply the same native profile to both ACP processes. Never changes global settings. */
    sandbox?: GrokBuildSandboxGrant;
    /** Exact contents in private application-owned directories. Only a selected threshold can create a missing profile. */
    approvedSettings?: GrokBuildApprovedSettings;
  }>;

const processVariables = new Set([
  'HOME', 'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TEMP', 'TMP', 'USER', 'LOGNAME', 'TERM', 'SystemRoot', 'PATHEXT',
]);
const supported: ReadonlySet<string> = new Set([
  'version', 'readApproval', 'readAuthority', 'binaryPath', 'homePath', 'clientInfo', 'env', 'credentials',
  'processFactory', 'displayPolicy', 'onDiagnostic', 'limits', 'sessionIdentity', 'approvedSettings', 'noAutoUpdate', 'sandbox',
] satisfies (keyof GrokBuildControlledProviderOptions)[]);

function capture(input: GrokBuildControlledProviderOptions) {
  if (Reflect.ownKeys(input).some(key => typeof key !== 'string' || !supported.has(key))) {
    throw new TypeError('Unsupported controlled Grok Build option.');
  }
  const { binaryPath, homePath, processFactory, displayPolicy, onDiagnostic, limits } = input;
  const { env, credentials, clientInfo } = snapshotControlData({
    env: input.env, credentials: input.credentials, clientInfo: input.clientInfo,
  });
  if (!binaryPath || !homePath || !env || typeof env.HOME !== 'string' || !isAbsolute(env.HOME)
    || Object.keys(env).some(key => !processVariables.has(key))
    || !credentials || (credentials !== 'harness-login' && (typeof credentials.apiKey !== 'string'
      || credentials.apiKey !== credentials.apiKey.trim()))
    || !clientInfo || Object.keys(clientInfo).length !== 2 || [clientInfo.name, clientInfo.version].some(
      value => typeof value !== 'string' || !value.trim() || value.length > 128 || /[\p{Cc}]/u.test(value))) {
    throw new TypeError('Explicit Grok Build executable, home, credentials, minimal environment and client identity required.');
  }
  return grokBuildInstanceOptions({
    env, credentials, binaryPath, homePath, clientInfo, catalogWorkingDirectory: env.HOME,
    ...(processFactory && { processFactory }), ...(onDiagnostic && { onDiagnostic }), ...(displayPolicy && { displayPolicy }),
    ...(limits && { limits: snapshotControlData(limits) }),
  })({});
}

export function createGrokBuildControlledProvider(input: GrokBuildControlledProviderOptions): GrokBuildControlledProvider {
  const { sessionIdentity = 'reserved' } = input;
  if (sessionIdentity !== 'reserved' && sessionIdentity !== 'provider-assigned') {
    throw new TypeError('Unsupported Grok Build session identity.');
  }
  const noAutoUpdate = grokDiscoveryUpdateGrant(input);
  const sandbox = captureSandbox(input);
  const options = capture(input);
  const approvedSettings = snapshotGrokBuildSettings(input);
  const reservations = new Set<string>();
  return createControlledProvider(input, {
    providerKey: GROK_BUILD_PROVIDER_KEY,
    schema: grokBuildControlSchema,
    materialize: (definition, current) => createGrokBuildControlSource(
      options, definition, current, reservations, sessionIdentity, approvedSettings, noAutoUpdate, sandbox,
    ),
  });
}
