// ------------------------------------------------------------------------------------------------
//                googleCredentialText.ts - The text google-auth sends of a credential field, and how the file writes it - Dependencies: pythonJson, pythonRepr
// ------------------------------------------------------------------------------------------------

import { pythonJsonSent, pythonTruthy } from './pythonJson.js';
import { pythonBasic } from './pythonRepr.js';
import type { CodexStoreString } from './storeSchemas.js';

type Account = Readonly<Record<string, unknown>>;

/** Credential fields google-auth sends with `urlencode` or as Basic `"%s:%s"`; a service account's key must be a string. */
const SENT_AS_TEXT: Readonly<Record<string, readonly string[]>> = {
  authorized_user: ['client_secret', 'refresh_token'],
  external_account_authorized_user: ['client_secret', 'refresh_token'],
  external_account: ['client_secret'],
};
/** The fields `refresh_grant` and the STS refresh send in a form body (`_client.py`, `sts.py`). */
const FORM_FIELDS: Readonly<Record<string, readonly string[]>> = {
  authorized_user: ['client_secret', 'refresh_token', 'rapt_token'],
  external_account_authorized_user: ['refresh_token'],
};
/** Accounts whose client ID makes `utils.ClientAuthentication` send Basic `"%s:%s" % (client_id, client_secret or "")`. */
const BASIC_ACCOUNTS = new Set(['external_account', 'external_account_authorized_user']);

/** A value google-auth sends in a form body, spelled there with `quote_plus`. */
export const googleFormField = (value: CodexStoreString): boolean =>
  (FORM_FIELDS[String((value.owner as Account).type)] ?? []).includes(value.name);

export interface GoogleConvertedText {
  /** What `str()` sends; a list or dict whose `repr` depends on the consumer's Unicode version gives both spellings. */
  readonly sent: readonly CodexStoreString[];
  /** The value as the file writes it, where that differs from what is sent. */
  readonly written: readonly CodexStoreString[];
  /** Whether what is sent cannot be known exactly: a version-dependent `repr`, or a document with no document-order view. */
  readonly untraced: boolean;
}

const NONE: GoogleConvertedText = { sent: [], written: [], untraced: false };

/** A truthy field that is no string, as google-auth's `str()` sends it. A string field is learned as it is elsewhere. */
export function googleConvertedText(owner: object, name: string): GoogleConvertedText {
  const value = Object.getOwnPropertyDescriptor(owner, name)?.value as unknown;
  if (typeof value === 'string' || !pythonTruthy(value)) return NONE;
  const found = pythonJsonSent(owner, name);
  if (found === 'untraced') return { ...NONE, untraced: true };
  if (found === undefined) return NONE;
  const strings = (texts: readonly string[]) => texts.map((text) => ({ owner, name, text }));
  return { sent: strings(found.texts), written: strings(found.texts.includes(found.written) ? [] : [found.written]), untraced: found.dependent };
}

/** `"%s"` of a field whatever its type: the string, or each text its conversion may send. */
function texts(owner: Account, name: string): readonly string[] {
  const value = owner[name];
  return typeof value === 'string' ? [value] : googleConvertedText(owner, name).sent.map(({ text }) => text);
}

/** An account's converted credential fields, and the Basic credential its client ID and secret make. */
export function googleAccountText(account: Account): GoogleConvertedText & { readonly basic: readonly CodexStoreString[] } {
  const converted = (SENT_AS_TEXT[String(account.type)] ?? []).map((name) => googleConvertedText(account, name));
  const basic = BASIC_ACCOUNTS.has(String(account.type)) && pythonTruthy(account.client_id) && pythonTruthy(account.client_secret)
    ? texts(account, 'client_id').flatMap((user) => texts(account, 'client_secret').flatMap((password) => pythonBasic(user, password) ?? []))
    : [];
  return {
    sent: converted.flatMap(({ sent }) => sent),
    written: converted.flatMap(({ written }) => written),
    untraced: converted.some(({ untraced }) => untraced),
    // The Basic credential is no field of the file, so it takes no spelling from one.
    basic: basic.map((text) => ({ owner: account, name: '', text })),
  };
}
