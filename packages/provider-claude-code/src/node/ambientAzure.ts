// ------------------------------------------------------------------------------------------------
//                ambientAzure.ts - The files Claude Code's bundled `DefaultAzureCredential` reads, read as it reads them
// ------------------------------------------------------------------------------------------------
// On the Foundry route without a key or token, Claude Code asks `new DefaultAzureCredential()` for a token
// (tests/support/releases/2.1.328/ambient-stores.json pins it). Its environment link may read a client
// certificate file (AZURE_CLIENT_CERTIFICATE_PATH) and its workload identity link a federated token file
// (AZURE_FEDERATED_TOKEN_FILE); both are learned on every route, whichever link would resolve (D59).
// The environment's secrets are library variables (credentialVariables.ts); msal-node, which the library hands the
// client secret and the user's password, writes each body value with `encodeURIComponent`, so that spelling of
// AZURE_CLIENT_SECRET and AZURE_PASSWORD is learned too. Whichever link resolves, Entra ID mints the token Claude
// sends, so the route is untraced besides.

import { ambientKeyFile, ambientPath, ambientSecrets, type ClaudeCodeAmbientReader } from './ambientReader.js';
import { claudeCodeLearnedForms, type ClaudeCodeLearnedValue } from './credentialVariables.js';

/** A token-request body value as msal-node writes it; `encodeURIComponent` refuses a lone surrogate, and then nothing is sent. */
const bodyValue = (value: string): string[] => {
  try { return [encodeURIComponent(value)]; } catch { return []; }
};

/** Every Azure credential file the variables name, on any route; `uses` (Foundry with `DefaultAzureCredential`) reports the minted token. */
export async function claudeCodeAzureCredentials(reader: ClaudeCodeAmbientReader, uses: boolean): Promise<readonly ClaudeCodeLearnedValue[]> {
  const { env } = reader;
  if (uses) reader.onUntraced('azure:access_token');
  const read = async (path: string | undefined) => (path ? reader.read(ambientPath(reader, path)) : undefined);
  return [...ambientKeyFile('azure.certificateKey', await read(env.AZURE_CLIENT_CERTIFICATE_PATH), env.AZURE_CLIENT_CERTIFICATE_PASSWORD, reader.locked), ...ambientSecrets('azure.federatedTokenFile', await read(env.AZURE_FEDERATED_TOKEN_FILE)),
    ...claudeCodeLearnedForms(ambientSecrets('AZURE_CLIENT_SECRET', env.AZURE_CLIENT_SECRET), bodyValue),
    ...claudeCodeLearnedForms(ambientSecrets('AZURE_PASSWORD', env.AZURE_PASSWORD), bodyValue)];
}
