// ------------------------------------------------------------------------------------------------
//                updatePolicy.ts - ADR-0083 opt-in for isolated Grok discovery and one approved process
// ------------------------------------------------------------------------------------------------

export const grokIsolatedUpdateFlag = '--no-auto-update';

type Grant = { readonly noAutoUpdate?: true };

/** A discovery grant must be a deliberate host input. A later proposal cannot authorize an earlier probe. */
export function grokDiscoveryUpdateGrant(input: Grant): true | undefined {
  if (!('noAutoUpdate' in input)) return undefined;
  const property = Object.getOwnPropertyDescriptor(input, 'noAutoUpdate');
  if (!property?.enumerable || property.value !== true) throw new TypeError('Invalid Grok Build update policy.');
  return true;
}

/** Take the prefix only from the bound launch or the controlled probe. Never persist an update setting. */
export function grokControlledProcessArgs(grant: Grant, args: readonly string[]): readonly string[] {
  return Object.freeze(grant.noAutoUpdate === true ? [grokIsolatedUpdateFlag, ...args] : [...args]);
}
