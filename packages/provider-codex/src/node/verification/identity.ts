// ------------------------------------------------------------------------------------------------
//                identity.ts - Private account and route evidence on one native connection
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerClient } from '../client.js';
import { isCodexIdentifier } from '../guest/contract.js';
import type { CodexAuthMode } from '../homeLayout.js';
import { codexRecord, type CodexJsonValue } from '../protocol.js';
import { readVerifiedCodexDestination } from './destination.js';

function unavailable(): never {
  throw new Error('identity_unavailable');
}

// Positive native plan names from protocol/src/account.rs. Unknown future values
// can still use every control that does not depend on a non-Free account.
const imagePlans = new Set([
  'go', 'plus', 'pro', 'prolite', 'promax', 'team', 'self_serve_business_prolite', 'self_serve_business_usage_based',
  'business', 'ent26', 'hc_consumption', 'law', 'finserv', 'enterprise_cbp_automation', 'enterprise_cbp_usage_based',
  'enterprise', 'edu', 'edu_plus', 'edu_pro', 'sci', 'sci_plus',
]);

/** The approved key revision lives with the host authority. Codex can only confirm the login method. */
export function codexAccountEvidence(
  result: CodexJsonValue, route: CodexAuthMode, remember?: (values: readonly string[]) => void,
) {
  const { requiresOpenaiAuth, account, userId, workspaceRouting } = codexRecord(result);
  const { type, email, planType } = codexRecord(account);
  const { chatgptAccountId, backendOrigin, accountRoutingOverride } = codexRecord(workspaceRouting);
  // A partial reply can name a different person even though it cannot establish a new identity.
  const sensitive = [userId, chatgptAccountId, email].filter((value): value is string =>
    typeof value === 'string' && value.length > 0);
  remember?.(sensitive);
  if (requiresOpenaiAuth !== true) unavailable();
  if (route === 'api_key') {
    if (type !== 'apiKey' || userId != null || workspaceRouting != null) unavailable();
    return { identity: route, sensitive, destination: route, imageAccount: false } as const;
  }
  if (type !== 'chatgpt' || !isCodexIdentifier(userId) || !isCodexIdentifier(chatgptAccountId)) unavailable();
  if (backendOrigin !== 'https://chatgpt.com' || (accountRoutingOverride !== 'NO_CONSTRAINT'
    && accountRoutingOverride !== 'us' && accountRoutingOverride !== 'us_cr')) throw new Error('route_unverified');
  return {
    imageAccount: typeof planType === 'string' && imagePlans.has(planType),
    identity: JSON.stringify([route, userId, chatgptAccountId, accountRoutingOverride]),
    sensitive, destination: { chatgptWorkspace: chatgptAccountId },
  };
}

export async function readVerifiedCodexIdentity(
  client: CodexAppServerClient, cwd: string, route: CodexAuthMode, signal: AbortSignal, assertCurrent: () => void,
): Promise<{ readonly identity: string; readonly imageAccount: boolean; readonly sensitive: readonly string[]; readonly config: CodexJsonValue }> {
  const account = await client.readAccount({ refreshToken: false, signal }).catch(unavailable);
  const { identity, imageAccount, sensitive, destination } = codexAccountEvidence(account, route);
  assertCurrent();
  try {
    const config = await readVerifiedCodexDestination(client, cwd, signal, destination);
    return { identity, sensitive, config, imageAccount };
  } catch {
    throw new Error('route_unverified');
  }
}
