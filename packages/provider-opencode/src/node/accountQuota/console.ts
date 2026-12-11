// ------------------------------------------------------------------------------------------------
//                console.ts - OpenCode's own usage limits read for the Console workspace it is signed in to (D29)
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import {
  parseAgentAccountQuotaSnapshot, parseAgentIsoDateTime, type AgentAccountQuotaApplicability, type AgentAccountQuotaSnapshot,
  type AgentAccountQuotaWindow, type AgentIsoDateTime,
} from '@agen-ai/agent-protocol';
import type { AccountQuotaNativeRead } from '@agen-ai/provider-kit/node';
import { z } from 'zod/v4';

import { openCodeBuilt, type OpenCodeDraft } from '../fittedPositions.js';
import type { OpenCodeFittedText } from '../fittedText.js';
import { openCodeOffers } from '../advertisement.js';
import type { OpenCodeCredentialGuard } from '../credentials.js';
import { openCodeRawString, type OpenCodeRawText } from '../raw.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from '../transport/client.js';

export const OPENCODE_USAGE_LIMITS_ROUTE = 'GET /api/experimental/usage/limits';
const LABEL_MAX = 160;
const MODEL_IDS_MAX = 32;
const WEEK_SECONDS = 7 * 24 * 60 * 60;

const Meter = z.object({ percent: z.number().finite().min(0).max(100), limited: z.boolean(), resetsAt: z.number().finite() });
const Budget = z.object({
  id: openCodeRawString(z.string().min(1).max(512)),
  limit: z.number().finite().min(0),
  spent: z.number().finite().min(0),
  coverage: z.string().optional(),
  models: z.array(z.object({ providerID: z.string().min(1), modelID: openCodeRawString(z.string().min(1)), name: openCodeRawString(z.string()).optional() })).max(256).optional(),
  resetsAt: z.number().finite().optional(),
});
const Limits = z.object({
  workspace: z.object({ name: openCodeRawString(z.string()).optional() }).optional(),
  go: z.object({ rolling: Meter.optional(), weekly: Meter.optional(), monthly: Meter.optional() }).optional(),
  budgets: z.array(Budget).max(64).default([]),
});

const GO_WINDOWS = Object.freeze([
  { key: 'rolling', label: 'Rolling included quota', period: { kind: 'rolling' } },
  { key: 'weekly', label: 'Weekly included quota', period: { kind: 'fixed', durationSeconds: WEEK_SECONDS } },
  { key: 'monthly', label: 'Monthly included quota', period: { kind: 'billing_cycle', unit: 'month' } },
] as const);

/**
 * One read on the instance's own OpenCode: unpublished route or no Console sign-in is inapplicable, a refused sign-in
 * needs authentication, anything else is temporarily unavailable.
 */
export async function readOpenCodeConsoleQuota(client: OpenCodeHttpClient, signal: AbortSignal): Promise<AccountQuotaNativeRead> {
  if (!await openCodeOffers(client, OPENCODE_USAGE_LIMITS_ROUTE)) return { kind: 'status', state: 'inapplicable' };
  try {
    const answer = await client.request<{ data?: unknown }>({ operation: 'experimental.usage.limits', method: 'GET',
      path: '/api/experimental/usage/limits', located: true, signal });
    return answer?.data === null || answer?.data === undefined ? { kind: 'status', state: 'inapplicable' } : { kind: 'value', value: answer.data };
  } catch (error) {
    if (signal.aborted || !(error instanceof OpenCodeTransportError)) throw error;
    if (error.category === 'not_found') return { kind: 'status', state: 'inapplicable' };
    if (error.category === 'unauthorized') return { kind: 'status', state: 'authentication_required' };
    return { kind: 'status', state: 'temporarily_unavailable' };
  }
}

const at = (epochMs: number) => parseAgentIsoDateTime(new Date(epochMs).toISOString());
const cents = (dollars: number) => Math.round(dollars * 100);

/**
 * `all` covers every model. `models`, and a coverage the provider does not know, apply to the models OpenCode lists, as
 * OpenCode's own TUI applies them; no list, or more models than the protocol holds, is unknown.
 */
function applicability(budget: z.infer<typeof Budget>): AgentAccountQuotaApplicability {
  if (budget.coverage === 'all') return { kind: 'account' };
  const modelIds = [...new Set((budget.models ?? []).map((model) => `${model.providerID}/${model.modelID}`))];
  if (modelIds.length === 0 || modelIds.length > MODEL_IDS_MAX) return { kind: 'unknown' };
  return { kind: 'models', modelIds };
}

/** The instance's credential guard: OpenCode's values settled whole, and bounded between units of what that publishes. */
export type OpenCodeQuotaCredentials = Pick<OpenCodeCredentialGuard, 'fit' | 'join'>;

/**
 * `Console budget: ` and each model's name, a native value of its own, settled whole and fitted on one line in the room
 * the names before it left; a name cut there ends the label.
 */
function budgetLabel(names: readonly OpenCodeRawText[], credentials: OpenCodeQuotaCredentials): OpenCodeFittedText {
  const pieces: Parameters<OpenCodeQuotaCredentials['join']>[0][number][] = ['Console budget'];
  let length = 'Console budget'.length;
  for (const [index, name] of names.entries()) {
    const separator = index === 0 ? ': ' : ', ';
    const room = LABEL_MAX - length - separator.length;
    const whole = credentials.fit(name, Number.MAX_SAFE_INTEGER, 'single_line');
    const shown = whole.text.length <= room ? whole : room > 0 ? credentials.fit(name, room, 'single_line') : undefined;
    if (shown?.text) {
      pieces.push(separator, shown);
      length += separator.length + shown.text.length;
    }
    if (shown?.text !== whole.text) break;
  }
  return credentials.join(pieces);
}

/** OpenCode's budget id, verbatim (an identifier, item 6), or a digest of it when it is longer than a window id carries. */
function budgetWindowId(id: string): string {
  const windowId = `budget:${id}`;
  return windowId.length <= LABEL_MAX && /^\S(?:.*\S)?$/u.test(windowId) && !/\p{Cc}/u.test(windowId) ? windowId
    : `budget:${createHash('sha256').update(id).digest('hex').slice(0, 24)}`;
}

function budgetWindow(budget: z.infer<typeof Budget>, observedAt: AgentIsoDateTime, credentials: OpenCodeQuotaCredentials): OpenCodeDraft<AgentAccountQuotaWindow> {
  return {
    poolId: 'opencode-console-budget', windowId: budgetWindowId(budget.id),
    label: budgetLabel((budget.models ?? []).map((model) => model.name ?? model.modelID), credentials),
    allowanceKind: 'extra', applicability: applicability(budget), period: { kind: 'unknown' },
    measurement: { kind: 'money', currency: 'USD', scale: 2, usedMinorUnits: cents(budget.spent), limitMinorUnits: cents(budget.limit),
      remainingMinorUnits: Math.max(0, cents(budget.limit) - cents(budget.spent)),
      ...(budget.limit > 0 ? { usedPercent: Math.min(100, (budget.spent / budget.limit) * 100) } : {}) },
    observedAt, ...(budget.resetsAt === undefined ? {} : { reset: { at: at(budget.resetsAt), precision: 'reported' as const, observedAt } }),
  };
}

/** Each read is OpenCode's whole answer; nothing is observed between reads. */
export function createOpenCodeConsoleQuotaNormalizer(credentials: OpenCodeQuotaCredentials) {
  return ({ sourceId }: { sourceId: string }) => {
    let revision = 0;
    return Object.freeze({
      captureRead: () => revision,
      applyRead(value: unknown, observedAt: AgentIsoDateTime): AgentAccountQuotaSnapshot {
        revision += 1;
        return openCodeConsoleQuotaSnapshot({ sourceId, value, observedAt, credentials });
      },
    });
  };
}

/** OpenCode's usage limits as a snapshot: Go meters are included allowance, Console budgets extra spending caps. */
export function openCodeConsoleQuotaSnapshot(input: Readonly<{
  sourceId: string; value: unknown; observedAt: AgentIsoDateTime; credentials: OpenCodeQuotaCredentials;
}>): AgentAccountQuotaSnapshot {
  const limits = Limits.parse(input.value);
  const { observedAt } = input;
  const meters = GO_WINDOWS.flatMap((spec) => {
    const meter = limits.go?.[spec.key];
    return meter ? [{ meter, window: { poolId: 'opencode-go-account', windowId: spec.key, label: spec.label, allowanceKind: 'included' as const,
      applicability: { kind: 'account' as const }, period: spec.period, measurement: { kind: 'percentage' as const, usedPercent: meter.percent },
      observedAt, reset: { at: at(meter.resetsAt), precision: 'reported' as const, observedAt } } }] : [];
  });
  const budgets = limits.budgets.map((budget) => budgetWindow(budget, observedAt, input.credentials));
  const name = limits.workspace?.name ? input.credentials.fit(limits.workspace.name, LABEL_MAX, 'single_line') : undefined;
  return openCodeBuilt({
    schemaVersion: 1, sourceId: input.sourceId, observedAt, state: 'available',
    completeness: meters.length === GO_WINDOWS.length || !limits.go ? 'complete' : 'partial',
    ...(name?.text ? { accountLabel: name } : {}),
    windows: [...meters.map(({ window }) => window), ...budgets],
    allowance: {
      included: meters.some(({ meter }) => meter.limited) ? 'exhausted' : meters.length === GO_WINDOWS.length ? 'allowed' : 'unknown',
      extra: 'unknown', reserve: 'unknown',
    },
  }, parseAgentAccountQuotaSnapshot);
}
