// ------------------------------------------------------------------------------------------------
//                policies.ts - Display policies a binding may apply (D33) - Node test support
// ------------------------------------------------------------------------------------------------

import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';
import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

/** Hostd's member text: a label of ASCII letters, digits and `` .,_:;!?%+()'&-``. */
const MEMBER_TEXT = /^[A-Za-z0-9 .,_:;!?%+()'&-]{1,120}$/u;
/** `OpenCode default (<name>)` stays within 120 characters of member text. */
const MEMBER_TEXT_DEFAULT_NAME = /^[A-Za-z0-9 .,_:;!?%+()'&-]{1,101}$/u;

/** The kit's ready-made policy: secrets and credential URLs redacted in display text, refused as identities. */
export const redactingPolicy: ProviderDisplayPolicy = createRedactingDisplayPolicy();

/** A non-idempotent display policy: every display value it is shown comes back bracketed. */
export const bracketingPolicy: ProviderDisplayPolicy = (value, { kind }) => kind === 'display' ? `⟦${value}⟧` : value;

/**
 * Hostd's Workspaces rule reproduced as a binding's policy: default labels and an unlisted choice's label are shown
 * only as member text (ASCII letters, digits and `` .,_:;!?%+()'&-``), on top of the kit's redaction.
 */
export const memberTextPolicy: ProviderDisplayPolicy = (value, context) => {
  const redacted = redactingPolicy(value, context);
  if (context.field === 'configuration.default' && context.kind === 'display') {
    return redacted !== undefined && MEMBER_TEXT_DEFAULT_NAME.test(redacted) ? redacted : undefined;
  }
  if (context.field === 'configuration.label' && context.kind === 'display') {
    return redacted !== undefined && MEMBER_TEXT.test(value) ? value : undefined;
  }
  return redacted;
};
