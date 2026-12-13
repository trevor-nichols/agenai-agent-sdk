// ------------------------------------------------------------------------------------------------
//                accountQuota.ts - Claude's plan rate limits for the user's own login (D29, D32)
// ------------------------------------------------------------------------------------------------
// The SDK's usage method (the structured data behind `/usage`, still named experimental) answers in a
// short-lived query: utilization and reset time of each plan window Claude reports. Claude says when
// plan limits do not apply (an API key or a cloud provider), and the API-key route never asks. Windows
// keep Claude's own names; nothing Claude does not report (period kind, exhaustion, money) is inferred.

import { createHash } from 'node:crypto';

import {
  AGENT_ACCOUNT_QUOTA_MAX_LABEL_LENGTH, parseAgentAccountQuotaSnapshot, parseAgentIsoDateTime,
  type AgentAccountQuotaSnapshot, type AgentAccountQuotaWindow, type AgentIsoDateTime,
} from '@agen-ai/agent-protocol';
import type { AgentAccountQuotaPort } from '@agen-ai/agent-runtime';
import { createAccountQuotaObservation, type AccountQuotaNativeRead } from '@agen-ai/provider-kit/node';

import type { ClaudeCodeAuthStatus } from '../authentication/index.js';
import { claudeCodePublication, claudeCodePublished, type ClaudeCodeDraft } from '../credentials.js';
import { displayText } from '../displayText.js';
import { ClaudeCodeProviderError } from '../errors.js';
import { isNativeRecord, nativeArray, nativeRecord, nativeString, type NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeNativeQueries } from './nativeQuery.js';
import { claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';

/** The method's stable name first, should Anthropic stabilize it, then the name the SDK ships today. */
const USAGE_METHODS = ['usage', 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'] as const;
const PLAN_POOL = 'claude-plan';
const WINDOWS = Object.freeze([
  ['five_hour', '5-hour limit', 18_000, 'account'],
  ['seven_day', 'Weekly limit', 604_800, 'account'],
  ['seven_day_oauth_apps', 'Weekly limit (OAuth apps)', 604_800, 'unknown'],
  ['seven_day_opus', 'Weekly limit (Opus)', 604_800, 'unknown'],
  ['seven_day_sonnet', 'Weekly limit (Sonnet)', 604_800, 'unknown'],
] as const);
const KNOWN_KEYS = new Set<string>([...WINDOWS.map(([key]) => key), 'model_scoped', 'extra_usage']);

function label(value: unknown, fallback: string): ClaudeCodeFitted {
  return displayText(nativeString(value), 'configuration.label', AGENT_ACCOUNT_QUOTA_MAX_LABEL_LENGTH) ?? claudeCodeProviderFitted(fallback);
}

function moment(value: unknown): AgentIsoDateTime | undefined {
  try { return typeof value === 'string' ? parseAgentIsoDateTime(new Date(value).toISOString()) : undefined; } catch { return undefined; }
}

function measurement(utilization: unknown): AgentAccountQuotaWindow['measurement'] {
  return typeof utilization === 'number' && Number.isFinite(utilization) && utilization >= 0 && utilization <= 100
    ? { kind: 'percentage', usedPercent: utilization } : { kind: 'unknown' };
}

type Window = ClaudeCodeDraft<AgentAccountQuotaWindow>;

function window(input: { windowId: string; label: ClaudeCodeFitted; allowanceKind: 'included' | 'extra'; durationSeconds?: number;
  applicability: 'account' | 'unknown'; native: NativeRecord; observedAt: AgentIsoDateTime }): Window {
  const resetsAt = moment(input.native.resets_at);
  return {
    poolId: input.allowanceKind === 'included' ? PLAN_POOL : 'claude-extra-usage', windowId: input.windowId, label: input.label,
    allowanceKind: input.allowanceKind, applicability: { kind: input.applicability },
    period: { kind: 'unknown', ...(input.durationSeconds ? { durationSeconds: input.durationSeconds } : {}) },
    measurement: measurement(input.native.utilization), observedAt: input.observedAt,
    ...(resetsAt ? { reset: { at: resetsAt, precision: 'reported', observedAt: input.observedAt } } : {}),
  };
}

/** One snapshot of what Claude's usage answer reports about the plan, published from its fitted labels. */
export function claudeCodeAccountQuotaSnapshot(sourceId: string, value: unknown, observedAt: AgentIsoDateTime): AgentAccountQuotaSnapshot {
  const answer = nativeRecord(value);
  const limits = nativeRecord(answer.rate_limits);
  const windows: Window[] = [];
  for (const [key, name, durationSeconds, applicability] of WINDOWS) {
    if (isNativeRecord(limits[key])) {
      windows.push(window({ windowId: key, label: claudeCodeProviderFitted(name), allowanceKind: 'included', durationSeconds, applicability,
        native: limits[key], observedAt }));
    }
  }
  for (const entry of nativeArray(limits.model_scoped).map(nativeRecord)) {
    const scoped = nativeString(entry.display_name) ?? '';
    windows.push(window({ windowId: `model_scoped:${createHash('sha256').update(scoped).digest('hex').slice(0, 24)}`,
      label: label(entry.display_name, 'Weekly limit (model)'), allowanceKind: 'included', durationSeconds: 604_800,
      applicability: 'unknown', native: entry, observedAt }));
  }
  const extra = isNativeRecord(limits.extra_usage) ? limits.extra_usage : undefined;
  if (extra?.is_enabled === true) {
    windows.push(window({ windowId: 'extra_usage', label: claudeCodeProviderFitted('Extra usage'), allowanceKind: 'extra', applicability: 'account',
      native: extra, observedAt }));
  }
  // Extra usage amounts carry no stated unit, and a window Claude adds later has no mapping yet.
  const partial = (extra !== undefined && (extra.monthly_limit != null || extra.used_credits != null))
    || Object.entries(limits).some(([key, entry]) => !KNOWN_KEYS.has(key) && entry !== null);
  const plan = nativeString(answer.subscription_type);
  const planLabel = plan ? label(plan, 'Claude plan') : undefined;
  return claudeCodePublished(() => parseAgentAccountQuotaSnapshot(claudeCodePublication<unknown>({
    schemaVersion: 1, sourceId, observedAt, state: 'available', completeness: partial ? 'partial' : 'complete',
    ...(planLabel ? { planLabel } : {}),
    windows, allowance: { included: 'unknown', extra: extra?.is_enabled === false ? 'unavailable' : 'unknown', reserve: 'unknown' },
  })));
}

type UsageQuery = Partial<Record<(typeof USAGE_METHODS)[number], (options?: { skipBehaviors?: boolean }) => Promise<unknown>>>;

/** Claude's answer for the signed-in account, or the state it reports instead. */
export async function readClaudeCodeAccountQuota(input: {
  readonly queries: ClaudeCodeNativeQueries;
  readonly cwd: string;
  readonly readStatus: (signal?: AbortSignal) => Promise<ClaudeCodeAuthStatus>;
}, signal: AbortSignal): Promise<AccountQuotaNativeRead> {
  if ((await input.readStatus(signal)).state === 'unauthenticated') return { kind: 'status', state: 'authentication_required' };
  return input.queries.read({ purpose: 'claude_code_account_quota', cwd: input.cwd, signal }, async (connection) => {
    const query = connection.query as unknown as UsageQuery;
    const method = USAGE_METHODS.find((name) => typeof query[name] === 'function');
    if (!method) throw new ClaudeCodeProviderError('claude_code_account_quota_unsupported', 'The installed Claude Agent SDK has no usage read.');
    const answer = nativeRecord(await query[method]!.call(query, { skipBehaviors: true }));
    if (answer.rate_limits_available === false) return { kind: 'status', state: 'inapplicable' };
    if (answer.rate_limits_available !== true || !isNativeRecord(answer.rate_limits)) return { kind: 'status', state: 'temporarily_unavailable' };
    return { kind: 'value', value: answer };
  });
}

export interface ClaudeCodeAccountQuota {
  readonly port: AgentAccountQuotaPort;
  /** A login or sign-out changed the account: the next read starts from Claude's answer again. */
  invalidate(): void;
  readonly dispose: () => Promise<void>;
}

export function createClaudeCodeAccountQuota(input: {
  readonly route: 'api_key' | 'harness_login';
  readonly queries: ClaudeCodeNativeQueries;
  readonly cwd: string;
  readonly readStatus: (signal?: AbortSignal) => Promise<ClaudeCodeAuthStatus>;
  readonly now: () => Date;
}): ClaudeCodeAccountQuota {
  let generation = 0;
  const observation = createAccountQuotaObservation({
    connection: input.route === 'api_key' ? { kind: 'inapplicable' } : {
      kind: 'credential_bound',
      // Claude Code stores its own login; the instance's login and sign-out mark each change of account.
      readCredentialAuthority: () => ({ device: 0, inode: 0,
        contentDigest: createHash('sha256').update(`claude-code-login:${generation}`).digest('hex') }),
      readNative: (signal) => readClaudeCodeAccountQuota(input, signal),
    },
    createNormalizer: ({ sourceId }) => ({
      captureRead: () => generation,
      applyRead: (value, observedAt) => claudeCodeAccountQuotaSnapshot(sourceId, value, observedAt),
    }),
    applyObservation: () => ({ snapshot: null, refreshRequired: false }),
    now: input.now,
  });
  return Object.freeze({
    port: observation.port,
    invalidate(): void {
      generation += 1;
      observation.invalidate();
    },
    dispose: observation.dispose,
  });
}
