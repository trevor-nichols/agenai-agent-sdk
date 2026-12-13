// ------------------------------------------------------------------------------------------------
//                redactingPolicy.ts - From providerAdapters/grokBuild/publication.ts and outputBoundary.ts
// ------------------------------------------------------------------------------------------------

import type { ProviderDisplayPolicy } from '../../display/policy.js';
import { containsProviderSensitiveText, providerDisplayText } from './providerDisplayText.js';

export function createRedactingDisplayPolicy(): ProviderDisplayPolicy {
  return (value, { kind }) => {
    if (kind === 'identity') return containsProviderSensitiveText(value) ? undefined : value;
    const redacted = providerDisplayText(value);
    return redacted === value.normalize('NFC').trim() ? value : redacted;
  };
}
