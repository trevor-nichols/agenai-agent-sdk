// ------------------------------------------------------------------------------------------------
//                account.ts - Codex's own account state from account/read, without identities
// ------------------------------------------------------------------------------------------------

import { createAgentAuthenticationState, type AgentAuthenticationState } from '@agen-ai/agent-runtime';

import type { CodexAppServerClient } from '../client.js';
import { codexMethodUnoffered } from '../client/unoffered.js';
import type { CodexAuthMode } from '../homeLayout.js';
import type { CodexJsonValue } from '../protocol.js';

export type CodexAccountType = 'apiKey' | 'chatgpt' | 'amazonBedrock' | 'gcp';

/**
 * What Codex's `account/read` shows, reduced to its kind and plan; email, workspace and account ids are never read.
 * A result this provider cannot verify is `unknown`, never a sign-in; `unsupported` is a Codex without `account/read`.
 */
export type CodexAccountSummary =
  | Readonly<{ kind: 'signed_out' }>
  | Readonly<{ kind: 'not_required' }>
  | Readonly<{ kind: 'signed_in'; accountType: CodexAccountType; planType?: string }>
  | Readonly<{ kind: 'unknown' }>
  | Readonly<{ kind: 'unsupported' }>;

export const CODEX_ACCOUNT_UNKNOWN: CodexAccountSummary = Object.freeze({ kind: 'unknown' });
const CODEX_ACCOUNT_UNSUPPORTED: CodexAccountSummary = Object.freeze({ kind: 'unsupported' });

/** An `account/read` Codex definitively does not offer reads as `unsupported`; any other failure is rethrown. */
export function codexAccountReadFailure(error: unknown): CodexAccountSummary {
  if (codexMethodUnoffered(error, 'account/read')) return CODEX_ACCOUNT_UNSUPPORTED;
  throw error;
}

export function readCodexAccountSummary(client: CodexAppServerClient, signal?: AbortSignal): Promise<CodexAccountSummary> {
  return client.readAccount({ refreshToken: false, signal }).then(codexAccountSummary, codexAccountReadFailure);
}

export const CODEX_LOGIN_FLOWS = Object.freeze(['device_code', 'browser'] as const);

const ACCOUNT_TYPES: ReadonlySet<string> = new Set<CodexAccountType>(['apiKey', 'chatgpt', 'amazonBedrock', 'gcp']);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function codexAccountSummary(value: CodexJsonValue): CodexAccountSummary {
  if (!isRecord(value) || typeof value.requiresOpenaiAuth !== 'boolean') return CODEX_ACCOUNT_UNKNOWN;
  const account = value.account;
  if (account === null || account === undefined) {
    return Object.freeze({ kind: value.requiresOpenaiAuth ? 'signed_out' : 'not_required' });
  }
  if (!isRecord(account) || typeof account.type !== 'string' || !ACCOUNT_TYPES.has(account.type)) {
    return CODEX_ACCOUNT_UNKNOWN;
  }
  const accountType = account.type as CodexAccountType;
  const planType = accountType === 'chatgpt' && typeof account.planType === 'string' && account.planType.length > 0
    ? account.planType
    : undefined;
  return Object.freeze({ kind: 'signed_in', accountType, ...(planType === undefined ? {} : { planType }) });
}

export function codexLoginRequired(summary: CodexAccountSummary): boolean {
  return summary.kind === 'signed_out';
}

/** Whether Codex shows the account an instance's route signs in with: the API key it was given, or a stored login. */
export function codexRouteSignedIn(authMode: CodexAuthMode, summary: CodexAccountSummary): boolean {
  if (authMode === 'api_key') return summary.kind === 'signed_in' && summary.accountType === 'apiKey';
  return summary.kind === 'signed_in' || summary.kind === 'not_required';
}

/** Whether Codex's account keeps the route from running; a Codex without `account/read` leaves that to Codex itself. */
export function codexRouteRefused(authMode: CodexAuthMode, summary: CodexAccountSummary): boolean {
  return summary.kind !== 'unsupported' && !codexRouteSignedIn(authMode, summary);
}

export function codexSameAccount(left: CodexAccountSummary, right: CodexAccountSummary): boolean {
  if (left.kind !== 'signed_in' || right.kind !== 'signed_in') return left.kind === right.kind && left.kind !== 'unknown';
  return left.accountType === right.accountType && left.planType === right.planType;
}

export function codexPlanLabel(planType: string | undefined): string | undefined {
  switch (planType) {
    case 'free':
      return 'ChatGPT Free Subscription';
    case 'go':
      return 'ChatGPT Go Subscription';
    case 'plus':
      return 'ChatGPT Plus Subscription';
    case 'pro':
      return 'ChatGPT Pro 20x Subscription';
    case 'prolite':
      return 'ChatGPT Pro 5x Subscription';
    case 'team':
      return 'ChatGPT Team Subscription';
    case 'self_serve_business_usage_based':
    case 'business':
      return 'ChatGPT Business Subscription';
    case 'enterprise_cbp_usage_based':
    case 'enterprise':
      return 'ChatGPT Enterprise Subscription';
    case 'edu':
      return 'ChatGPT Edu Subscription';
    case 'unknown':
      return 'ChatGPT Subscription';
    default:
      return undefined;
  }
}

/** Readiness diagnostics for the route an instance uses; the logged-in route names Codex's account kind and plan. */
export function codexAuthenticationDiagnostics(authMode: CodexAuthMode, summary: CodexAccountSummary): Record<string, unknown> {
  if (authMode === 'api_key') return { route: 'api_key' };
  switch (summary.kind) {
    case 'signed_out':
      return { route: 'harness_login', loginFlows: [...CODEX_LOGIN_FLOWS] };
    case 'not_required':
      return { route: 'harness_login', accountType: null };
    case 'unknown':
    case 'unsupported':
      return { route: 'harness_login', account: summary.kind };
    case 'signed_in':
      return {
        route: 'harness_login',
        accountType: summary.accountType,
        ...(summary.planType === undefined ? {} : { planType: summary.planType }),
      };
  }
}

const ACCOUNT_LABELS: Readonly<Record<CodexAccountType, string>> = Object.freeze({
  apiKey: 'OpenAI API key',
  chatgpt: 'ChatGPT account',
  amazonBedrock: 'Amazon Bedrock',
  gcp: 'Google Cloud Vertex AI',
});

/** The instance's sign-in state from Codex's own `account/read`; whatever Codex does not confirm stays `unknown`. */
export function codexAuthenticationState(
  authMode: CodexAuthMode,
  summary: CodexAccountSummary,
  checkedAt: string,
): AgentAuthenticationState {
  if (authMode === 'api_key') {
    return createAgentAuthenticationState(codexRouteSignedIn(authMode, summary)
      ? { status: 'authenticated', checkedAt, method: 'api_key', accountLabel: ACCOUNT_LABELS.apiKey }
      : { status: 'unknown', checkedAt });
  }
  switch (summary.kind) {
    case 'unknown':
    case 'unsupported':
      return createAgentAuthenticationState({ status: 'unknown', checkedAt });
    case 'signed_out':
      return createAgentAuthenticationState({ status: 'unauthenticated', checkedAt });
    case 'not_required':
      return createAgentAuthenticationState({ status: 'authenticated', checkedAt, method: 'harness_login' });
    case 'signed_in': {
      const planLabel = codexPlanLabel(summary.planType);
      return createAgentAuthenticationState({
        status: 'authenticated',
        checkedAt,
        method: summary.accountType === 'amazonBedrock' || summary.accountType === 'gcp' ? 'cloud_provider' : 'harness_login',
        accountLabel: ACCOUNT_LABELS[summary.accountType],
        ...(planLabel === undefined ? {} : { planLabel }),
      });
    }
  }
}
