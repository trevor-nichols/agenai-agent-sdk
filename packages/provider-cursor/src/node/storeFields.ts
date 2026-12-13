// ------------------------------------------------------------------------------------------------
//                storeFields.ts - Learn a credential store's strings by their classification
// ------------------------------------------------------------------------------------------------

import { cursorJsonChild, type CursorCredentialForm, type CursorJsonLocation } from './credentialValues.js';

export interface StoreClassification {
  readonly credential: ReadonlySet<string>;
  readonly ordinary: ReadonlySet<string>;
}

type Forms = (value: string, location?: CursorJsonLocation) => readonly CursorCredentialForm[];

const scalar = (value: unknown) => value === null || ['string', 'number', 'boolean'].includes(typeof value);

// Credential fields are learned in the forms Cursor sends them in. Ordinary fields hold
// no secret when they hold the scalars or lists their schema defines. Every other string,
// at any depth and under an ordinary field holding anything else, is learned at the
// 8-character floor until it is classified.
export function learnStoreValues(value: unknown, classification: StoreClassification | undefined, forms: {
  credential: Forms;
  unclassified: Forms;
}, values: CursorCredentialForm[], location?: CursorJsonLocation) {
  if (typeof value === 'string') {
    values.push(...forms.unclassified(value, location));
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) learnStoreValues(item, undefined, forms, values, cursorJsonChild(location, index));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [field, child] of Object.entries(value)) {
    if (classification?.credential.has(field) && typeof child === 'string') {
      values.push(...forms.credential(child, cursorJsonChild(location, field)));
    } else if (!classification?.ordinary.has(field) || !(scalar(child) || (Array.isArray(child) && child.every(scalar)))) {
      learnStoreValues(child, undefined, forms, values, cursorJsonChild(location, field));
    }
  }
}

export const classification = (credential: readonly string[], ordinary: readonly string[]): StoreClassification =>
  ({ credential: new Set(credential), ordinary: new Set(ordinary) });
