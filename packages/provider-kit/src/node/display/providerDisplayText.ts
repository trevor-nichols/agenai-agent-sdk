// ------------------------------------------------------------------------------------------------
//                providerDisplayText.ts - Sensitive harness text detection and redaction
// ------------------------------------------------------------------------------------------------

import { containsHostSensitiveMaterial, containsHostUrlCredentialMaterial } from '../../display/sensitiveMaterial.js';
import { redactHostSensitiveText } from './sensitiveTextRedaction.js';

/** A JSON Web Token: a base64url JSON header and payload, which the shared checks do not recognize bare. */
export const PROVIDER_JWT_PATTERN = /eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?/gu;

export function containsProviderSensitiveText(value: string): boolean {
  return containsHostSensitiveMaterial(value) || containsHostUrlCredentialMaterial(value)
    || value.normalize('NFC').search(PROVIDER_JWT_PATTERN) >= 0;
}

/**
 * A signed query outside an `http(s)` URL may survive text redaction and must be omitted.
 */
export function providerDisplayText(value: string): string | undefined {
  const redacted = redactHostSensitiveText(value).replace(PROVIDER_JWT_PATTERN, '[redacted]').trim();
  return redacted && !containsProviderSensitiveText(redacted) ? redacted : undefined;
}
