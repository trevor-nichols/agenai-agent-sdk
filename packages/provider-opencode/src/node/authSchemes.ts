// ------------------------------------------------------------------------------------------------
//                authSchemes.ts - The genuine HTTP authentication schemes a header value may lead with (item 6)
// ------------------------------------------------------------------------------------------------

/**
 * The one list of genuine schemes (item 6, review 34 B): IANA's HTTP Authentication Scheme Registry, the widely
 * deployed `AWS4-HMAC-SHA256` and `Signature`.
 */
const IANA = ['SCRAM-SHA-256', 'SCRAM-SHA-1', 'PrivateToken', 'Concealed', 'Negotiate', 'Bearer', 'Digest', 'Mutual', 'Basic', 'OAuth', 'vapid',
  'DPoP', 'GNAP', 'HOBA'];
const DEPLOYED = ['AWS4-HMAC-SHA256', 'Signature'];
const SCHEMES = [...IANA, ...DEPLOYED];

/** The schemes as one alternation, for case-insensitive expressions (none holds a character special outside a class). */
export const OPENCODE_AUTHORIZATION_SCHEMES = SCHEMES.join('|');
/** Schemes admitted under any name in their registered case before one token of at least 16 characters. */
export const OPENCODE_DISTINCT_SCHEMES = ['Api-Token', 'Api-Key', 'Bearer', 'ApiKey', 'Basic', 'Token', 'DPoP'].join('|');
