// ------------------------------------------------------------------------------------------------
//                mapperPayloads.ts - Closed bounded Grok Build payload readers
// ------------------------------------------------------------------------------------------------

import { GrokBuildTurnMappingError } from './mapperTypes.js';
export { containsGrokBuildSensitiveText } from './displayText.js';

export const GROK_BUILD_PROVIDER_TEXT_MAX_BYTES = 16_384;
export const GROK_BUILD_COLLECTION_LIMIT = 100;

export function grokBuildRecord(
  value: unknown,
  reasonCode = 'grok_build_update_shape_invalid',
): Readonly<Record<string, unknown>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new GrokBuildTurnMappingError(reasonCode);
  }
  return value as Readonly<Record<string, unknown>>;
}

export function grokBuildString(
  value: unknown,
  reasonCode = 'grok_build_update_string_invalid',
  maxBytes = GROK_BUILD_PROVIDER_TEXT_MAX_BYTES,
): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new GrokBuildTurnMappingError(reasonCode);
  }
  const encoded = Buffer.from(value, 'utf8');
  if (encoded.byteLength === 0 || encoded.byteLength > maxBytes
    || encoded.toString('utf8') !== value) {
    throw new GrokBuildTurnMappingError(reasonCode);
  }
  return value;
}

export function grokBuildIdentifier(
  value: unknown,
  reasonCode = 'grok_build_update_identity_invalid',
): string {
  const identifier = grokBuildString(value, reasonCode, 512);
  if (/[^\u0020-\u007e]/u.test(identifier) || identifier.length > 256) {
    throw new GrokBuildTurnMappingError(reasonCode);
  }
  return identifier;
}

export function grokBuildArray(
  value: unknown,
  reasonCode = 'grok_build_update_collection_invalid',
): readonly unknown[] {
  if (!Array.isArray(value) || value.length > GROK_BUILD_COLLECTION_LIMIT) {
    throw new GrokBuildTurnMappingError(reasonCode);
  }
  return value;
}

