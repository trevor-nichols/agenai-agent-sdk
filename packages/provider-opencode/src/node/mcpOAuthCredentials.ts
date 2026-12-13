import { openCodeMcpOAuthEntries, type OpenCodeMcpFieldMapping } from './configurationFieldMapping.js';
import { openCodeCredentialClaims, openCodeReferenceSyntax } from './credentialNames.js';
import { OPENCODE_CREDENTIAL_SOURCES, type OpenCodeCredentialObservation } from './credentialSources.js';
import { openCodeFormSpelling } from './credentialUrls.js';

/** Patched @modelcontextprotocol/client 2.3.1 and 2.4.0 pass these fields as URLSearchParams. */
export function openCodeMcpOAuthForm(value: unknown): OpenCodeCredentialObservation[] {
  if (typeof value !== 'string' || !value) return [];
  const spelling = openCodeFormSpelling(value);
  return spelling === undefined ? [] : [{ source: 'mcpOAuthForm', value, spellings: [spelling] }];
}

export function openCodeMcpOAuthClient(clientID: unknown, secret: unknown): OpenCodeCredentialObservation[] {
  if (typeof clientID !== 'string' || typeof secret !== 'string' || !secret) return [];
  const observations = openCodeMcpOAuthForm(secret);
  const pair = `${clientID}:${secret}`;
  // The MCP SDK uses btoa, which sends a byte per code unit and rejects anything outside Latin-1.
  const bytes = Buffer.from(pair, 'latin1');
  if (bytes.toString('latin1') === pair) observations.push({ source: 'mcpOAuthBasic', value: bytes.toString('base64') });
  return observations;
}

type MemberEvidence = Readonly<{ syntax: string; unresolved: boolean }>;

export function openCodeConfiguredMcpOAuth({ effective, effectivePosition }: OpenCodeMcpFieldMapping, hasEffective: boolean,
  memberAt: (position: string, value: string) => MemberEvidence): OpenCodeCredentialObservation[] {
  const { minimum, literalScheme } = OPENCODE_CREDENTIAL_SOURCES.configurationField;
  return openCodeMcpOAuthEntries(effective, effectivePosition).flatMap(({ id, secret, idPosition, secretPosition }) => {
    if (typeof id !== 'string' || !id || typeof secret !== 'string') return [];
    const clientID = memberAt(idPosition, id);
    const pairable = !clientID.unresolved && (hasEffective || !openCodeReferenceSyntax(clientID.syntax, undefined, id));
    if (!hasEffective && !pairable) return [];
    const suppliedSecret = memberAt(secretPosition, secret);
    if (suppliedSecret.unresolved || !openCodeCredentialClaims(secret, minimum, false, undefined, suppliedSecret.syntax, literalScheme)
      .some(({ start, value }) => start === 0 && value === secret)) return [];
    return pairable ? openCodeMcpOAuthClient(id, secret) : openCodeMcpOAuthForm(secret);
  });
}
