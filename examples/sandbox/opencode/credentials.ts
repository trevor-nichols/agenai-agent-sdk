// ------------------------------------------------------------------------------------------------
//                credentials.ts - Encode one caller-selected key for the native OpenCode importer
// ------------------------------------------------------------------------------------------------

export function createOpenCodeKeyExport(key: string, provider: string): Uint8Array {
  return Buffer.from(JSON.stringify([{ id: 'cred_agenai-sandbox-selected', integrationID: provider,
    label: 'Explicit sandbox API key', active: true, value: { type: 'key', key } }]));
}
