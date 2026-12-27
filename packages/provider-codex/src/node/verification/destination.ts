// ------------------------------------------------------------------------------------------------
//                destination.ts - Native destination proof for verified Codex accounts - Dependencies: Codex client
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerClient } from '../client.js';
import { CodexAppServerRequestError } from '../client/contracts.js';
import { waitForCodexCaller } from '../client/joinedCall.js';
import { isCodexIdentifier } from '../guest/contract.js';
import { resolveCodexWorkingDirectory } from '../permissionProfile.js';
import { codexRecord, type CodexJsonObject, type CodexJsonValue } from '../protocol.js';
import type { CodexTransportConfiguration } from '../transport.js';

export const CODEX_OPENAI_API_BASE = 'https://api.openai.com/v1';
const CHATGPT_BASE = 'https://chatgpt.com/backend-api/';

type Destination = 'api_key' | { readonly chatgptWorkspace: string };

/** A launcher can create the directory. By initialize, both paths must resolve to the pinned instance home. */
export async function verifyCodexNativeHome(
  configuration: CodexTransportConfiguration | undefined, reported: unknown, signal?: AbortSignal,
): Promise<void> {
  const { codexHome, verifiedHome } = configuration ?? {};
  if (!verifiedHome || !codexHome || codexHome !== codexHome.trim() || typeof reported !== 'string' || reported !== reported.trim()) {
    throw new Error('route_unverified');
  }
  const paths = reported === codexHome ? [reported] : [reported, codexHome];
  try {
    const resolved = await waitForCodexCaller(Promise.all(paths.map(resolveCodexWorkingDirectory)), signal);
    if (resolved.every((path) => path === verifiedHome)) return;
  } catch {
    signal?.throwIfAborted();
    // Filesystem errors can contain private launch or native paths.
  }
  throw new Error('route_unverified');
}

function unverified(): never {
  throw new Error('codex_api_key_destination_unverified');
}

function hasLaunchOverrides(config: CodexJsonObject): boolean {
  return config.openai_base_url === CODEX_OPENAI_API_BASE && config.cli_auth_credentials_store === 'ephemeral';
}

/** A command-line override must not hide another endpoint or a redefinition of the built-in provider. */
function verifyLayer(config: CodexJsonObject, destination: Destination): void {
  const key = destination === 'api_key';
  if (config.openai_base_url !== undefined && config.openai_base_url !== (key ? CODEX_OPENAI_API_BASE : null)) unverified();
  if (config.model_provider != null && config.model_provider !== 'openai') unverified();
  if (config.forced_login_method != null && config.forced_login_method !== (key ? 'api' : 'chatgpt')) unverified();
  if (config.chatgpt_base_url != null && config.chatgpt_base_url !== CHATGPT_BASE) unverified();
  if (!key && config.forced_chatgpt_workspace_id != null) {
    const allowed = config.forced_chatgpt_workspace_id;
    const ids = Array.isArray(allowed) ? allowed : [allowed];
    if (!ids.every(isCodexIdentifier) || !ids.includes(destination.chatgptWorkspace)) unverified();
  }
  if (config.profile != null) unverified();
  for (const providers of [config.model_providers, config.profiles]) {
    if (providers !== undefined && (providers === null || typeof providers !== 'object'
      || Array.isArray(providers) || Object.keys(providers).length > 0)) unverified();
  }
}

function verifyConfiguration(result: CodexJsonValue, destination: Destination): void {
  const { config, layers } = codexRecord(result);
  const effective = codexRecord(config);
  // Codex reports null for an unset model_provider. Only the provider list can identify that default.
  if (!Object.hasOwn(effective, 'model_provider')) unverified();
  if (destination === 'api_key') {
    if (!hasLaunchOverrides(effective)) unverified();
  } else if (effective.chatgpt_base_url !== CHATGPT_BASE || effective.openai_base_url !== null
    || effective.model_providers === undefined) unverified();
  verifyLayer(effective, destination);
  if (!Array.isArray(layers) || !layers.length) unverified();
  let foundLaunch = false;
  for (const layer of layers) {
    const { config, name } = codexRecord(layer);
    if (!config || typeof config !== 'object' || Array.isArray(config)) unverified();
    const values = codexRecord(config);
    verifyLayer(values, destination);
    const source = codexRecord(name);
    if (destination !== 'api_key' && (!isCodexIdentifier(source.type) || source.profile != null)) unverified();
    if (destination === 'api_key' && source.type === 'sessionFlags') {
      if (foundLaunch || !hasLaunchOverrides(values)) unverified();
      foundLaunch = true;
    }
  }
  if (destination === 'api_key' && !foundLaunch) unverified();
}

/** Always read both native views on this connection, including the project's configuration layers. */
export async function readVerifiedCodexDestination(
  client: CodexAppServerClient, cwd: string, signal?: AbortSignal, destination: Destination = 'api_key',
): Promise<CodexJsonValue> {
  try {
    const read = await client.readConfig({ cwd, includeLayers: true, signal });
    verifyConfiguration(read, destination);
    const { defaultProviderId, data } = codexRecord(await client.listModelProviders(signal));
    if (defaultProviderId !== 'openai' || !Array.isArray(data) || data.length !== 1) unverified();
    const { id, baseUrl, settings } = codexRecord(data[0]);
    const provider = codexRecord(settings);
    // A null URL alone cannot prove a route. Only a confirmed ChatGPT workspace can use this native default.
    const expectedBase = destination === 'api_key' ? CODEX_OPENAI_API_BASE : null;
    if (id !== 'openai' || baseUrl !== expectedBase || provider.type !== 'openai'
      || Object.keys(provider).length !== 1) unverified();
    signal?.throwIfAborted();
    return read;
  } catch (error) {
    // Native errors may quote the rejected URL or configuration.
    if (error instanceof CodexAppServerRequestError) unverified();
    throw error;
  }
}
