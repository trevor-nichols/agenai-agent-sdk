// ------------------------------------------------------------------------------------------------
//                sdkAuthStore.ts - Learn the login Cursor's SDK keeps in its own auth store
// ------------------------------------------------------------------------------------------------

import { cursorHeaderCredentialForms, cursorJsonLocation, cursorLearnedForms, isCursorCredentialValue, type CursorCredentialForm, type CursorJsonLocation } from './credentialValues.js';
import { readRegularFile, type McpReadOptions } from './mcpCredentials.js';
import { classification, learnStoreValues } from './storeFields.js';

// The SDK's StoredSdkCredentials (auth/credential-store.d.ts). Its key is a login, kept
// at any length like the key the provider sees a login return.
export const cursorSdkAuthFields = {
  credential: ['apiKey'],
  ordinary: ['version', 'backendUrl', 'apiKeyExpiresAtMs', 'email', 'createdAtMs'],
} as const;
const fields = classification(cursorSdkAuthFields.credential, cursorSdkAuthFields.ordinary);
const storedForms = (value: string, location?: CursorJsonLocation) => cursorLearnedForms('sdk-auth-store', value, location);
// The SDK checks the complete envelope before making the stored key available to its API client.
function storedApiKey(record: unknown) {
  if (!record || typeof record !== 'object') return undefined;
  if (!('version' in record) || record.version !== 1
    || !('backendUrl' in record) || typeof record.backendUrl !== 'string'
    || !('createdAtMs' in record) || typeof record.createdAtMs !== 'number'
    || !('apiKey' in record) || typeof record.apiKey !== 'string'
    || ('apiKeyExpiresAtMs' in record && record.apiKeyExpiresAtMs !== undefined && typeof record.apiKeyExpiresAtMs !== 'number')
    || ('email' in record && record.email !== undefined && typeof record.email !== 'string')) return undefined;
  return record.apiKey;
}
const floor = (value: string, location?: CursorJsonLocation) => isCursorCredentialValue(value, 8) ? storedForms(value, location) : [];

export function cursorSdkAuthStoreCredentials(stored: unknown, written?: CursorJsonLocation) {
  const values: CursorCredentialForm[] = [];
  const apiKey = storedApiKey(stored);
  // A key the SDK rejects with its envelope is never sent, so it keeps only the store floor.
  learnStoreValues(stored, fields, { credential: apiKey === undefined ? floor : storedForms, unclassified: floor }, values, written);
  if (apiKey !== undefined && isCursorCredentialValue(apiKey)) {
    values.push(...cursorHeaderCredentialForms('Authorization', apiKey, 'Bearer '));
  }
  return values;
}

export async function readCursorSdkAuthCredentials(path: string, options: McpReadOptions = {}) {
  const text = await readRegularFile(path, options);
  if (text === undefined) return [];
  let found: CursorCredentialForm[];
  try { found = cursorSdkAuthStoreCredentials(JSON.parse(text), cursorJsonLocation(text, options.skipUnreadable)); } catch {
    options.skipUnreadable?.();
    return [];
  }
  options.found?.(found);
  return found;
}
