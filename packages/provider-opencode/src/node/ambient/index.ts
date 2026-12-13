// ------------------------------------------------------------------------------------------------
//                index.ts - Ambient credential readers for each OpenCode process that evaluates configuration
// ------------------------------------------------------------------------------------------------

import type { OpenCodeEvaluationContext, OpenCodeProcessContext, OpenCodeServiceContext } from '../configurationContext.js';
import { openCodeAwsCredentials } from './aws.js';
import { openCodeAzureCli } from './azure.js';
import { openCodeProcessEnvironmentCredentials } from './environment.js';
import { openCodeGoogleCredentials } from './google.js';
import { openCodeNpmCredentials } from './npm.js';
import { openCodeServiceConfiguration } from './serviceConfiguration.js';
import { openCodeStoreCredentials } from './stores.js';
import type { OpenCodeAmbientCredentials } from './types.js';
import { openCodeFamilyInUse, type OpenCodeCloudFamily } from './usage.js';

export type { OpenCodeAmbientCredentials, OpenCodeAmbientLaunch } from './types.js';

function familyUse(context: OpenCodeProcessContext) {
  const { process: runtime, documents, report } = context;
  const providers = context.kind === 'service' ? null : report?.providers;
  return (family: OpenCodeCloudFamily) => providers !== undefined && openCodeFamilyInUse(providers, documents, runtime.env, family);
}

/** A concrete provider list selects these readers without needing to wait for configuration documents. */
export async function openCodeAmbientProviderSources(context: OpenCodeEvaluationContext): Promise<readonly OpenCodeAmbientCredentials[]> {
  if (context.kind === 'attach') return [];
  const { process: runtime } = context;
  const inUse = familyUse(context);
  return Promise.all([openCodeAwsCredentials(runtime, inUse('amazon-bedrock')), openCodeGoogleCredentials(runtime, inUse('google-vertex')),
    ...(inUse('azure') ? [openCodeAzureCli(runtime).then(({ untraced, unread }): OpenCodeAmbientCredentials =>
      ({ observations: [], untraced, unread }))] : [])]);
}

async function readProcess(context: OpenCodeProcessContext, providerSources?: ReturnType<typeof openCodeAmbientProviderSources>) {
  const inUse = familyUse(context);
  const [stores, npm, environment, providers] = await Promise.all([openCodeStoreCredentials(context, inUse('claude-agent')),
    openCodeNpmCredentials(context.process), openCodeProcessEnvironmentCredentials(context), providerSources ?? openCodeAmbientProviderSources(context)]);
  const credentials = [npm, ...providers, environment, stores];
  const keychain = (inUse('claude-agent') && process.platform === 'darwin' ? 1 : 0) + (inUse('github-copilot') ? 1 : 0);
  return { observations: credentials.flatMap(({ observations }) => observations),
    untraced: credentials.reduce((total, { untraced }) => total + untraced, keychain),
    unread: credentials.reduce((total, { unread }) => total + unread, 0), service: stores.service };
}

/** Discover the service from the launch stores, then read its inputs as a separate process. */
export async function openCodeAmbientCredentials(context: OpenCodeEvaluationContext, providerSources?: ReturnType<typeof openCodeAmbientProviderSources>):
  Promise<OpenCodeAmbientCredentials & Readonly<{ serviceContext?: OpenCodeServiceContext }>> {
  if (context.kind === 'attach') return { observations: [], untraced: 1, unread: 0 };
  const { service, ...launch } = await readProcess(context, providerSources);
  if (context.kind !== 'launch' || !service) return launch;
  const { context: serviceContext, unread } = await openCodeServiceConfiguration(service, context);
  const found = await readProcess(serviceContext);
  return { observations: [...launch.observations, ...found.observations], untraced: launch.untraced + found.untraced,
    unread: launch.unread + unread + found.unread, serviceContext };
}
