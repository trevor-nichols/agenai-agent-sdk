// ------------------------------------------------------------------------------------------------
//                status.ts - Bounded fail-closed `claude auth status --json` parser
// ------------------------------------------------------------------------------------------------
// Claude Code 2.1.328 builds this document itself: `authMethod` is `none`, `third_party` (any apiProvider
// other than firstParty), `claude.ai`, `api_key_helper`, `oauth_token` or `api_key`, and the command
// exits 0 exactly when `loggedIn` is true. Only the fields below are read; email, organization, paths and
// every other field never reach the projection.

import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import { claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';
import type { ClaudeCodeProcessRegistry } from '../session/processRegistry.js';
import { runClaudeCodeAuthCommand } from './command.js';
import type { ClaudeCodeAccountObservation, ClaudeCodeAuthStatus } from './types.js';

export const CLAUDE_CODE_AUTH_STATUS_MAX_BYTES = 128 * 1_024;
const RAW_VALUE_MAX_LENGTH = 200;

const PLAN_LABELS = Object.freeze({
  pro: 'Claude Pro',
  max: 'Claude Max',
  team: 'Claude for Teams',
  enterprise: 'Claude for Enterprise',
} as const);

const PLAN_ALIASES: Readonly<Record<string, keyof typeof PLAN_LABELS>> = Object.freeze({
  pro: 'pro', 'claude pro': 'pro', claude_pro: 'pro', 'claude-pro': 'pro',
  max: 'max', 'claude max': 'max', claude_max: 'max', 'claude-max': 'max',
  team: 'team', teams: 'team', 'claude team': 'team', 'claude teams': 'team', 'claude for teams': 'team',
  claude_team: 'team', claude_teams: 'team',
  enterprise: 'enterprise', 'claude enterprise': 'enterprise', 'claude for enterprise': 'enterprise',
  claude_enterprise: 'enterprise',
});

const TEXT_FIELDS = ['authMethod', 'apiKeySource', 'apiProvider', 'subscriptionType'] as const;

export interface ClaudeCodeNativeAuthStatus {
  readonly loggedIn: boolean;
  readonly authMethod?: string;
  readonly apiKeySource?: string;
  readonly apiProvider?: string;
  readonly subscriptionType?: string;
  /** The raw `loginExpiresAt` value, serialized; compared, never published. */
  readonly loginExpiresAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Strict UTF-8, exactly one JSON object, a boolean `loggedIn`; consumed fields of the wrong type fail closed. */
export function parseClaudeCodeAuthStatus(bytes: Uint8Array): ClaudeCodeNativeAuthStatus | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > CLAUDE_CODE_AUTH_STATUS_MAX_BYTES) return undefined;
  let record: unknown;
  try {
    record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
  if (!isRecord(record) || typeof record.loggedIn !== 'boolean') return undefined;
  const fields: Partial<Record<(typeof TEXT_FIELDS)[number], string>> = {};
  for (const field of TEXT_FIELDS) {
    const value = Object.hasOwn(record, field) ? record[field] : null;
    if (value === null) continue;
    if (typeof value !== 'string' || value.length > RAW_VALUE_MAX_LENGTH || /\p{Cc}/u.test(value)) return undefined;
    fields[field] = value;
  }
  const expiry = Object.hasOwn(record, 'loginExpiresAt') ? record.loginExpiresAt : null;
  return Object.freeze({ loggedIn: record.loggedIn, ...fields, loginExpiresAt: JSON.stringify(expiry ?? null) });
}

function classify(status: ClaudeCodeNativeAuthStatus): ClaudeCodeAuthStatus['method'] {
  // A signed-in Cloud gateway is the harness's own /login; Claude reports it as loggedOut until then.
  if (status.apiProvider === 'gateway') return 'harness_login';
  if (status.authMethod === 'third_party' || (status.apiProvider !== undefined && status.apiProvider !== 'firstParty')) {
    return 'cloud_provider';
  }
  if (status.authMethod === 'claude.ai') return 'harness_login';
  if (status.authMethod === 'api_key_helper') return 'external_command';
  if (status.authMethod !== 'api_key') return undefined;
  if (status.apiKeySource === 'apiKeyHelper') return 'external_command';
  return status.apiKeySource === '/login managed key' ? 'harness_login' : 'api_key';
}

function planLabel(subscriptionType: string | undefined): ClaudeCodeFitted | undefined {
  const kind = subscriptionType === undefined ? undefined : PLAN_ALIASES[subscriptionType.trim().toLowerCase()];
  return kind === undefined ? undefined : claudeCodeProviderFitted(PLAN_LABELS[kind]);
}

export function projectClaudeCodeAuthStatus(
  native: ClaudeCodeNativeAuthStatus,
  redact: (text: string) => string,
): ClaudeCodeAccountObservation {
  const raw = {
    ...(native.authMethod === undefined ? {} : { authMethod: redact(native.authMethod) }),
    ...(native.apiKeySource === undefined ? {} : { apiKeySource: redact(native.apiKeySource) }),
  };
  const fingerprint = JSON.stringify([native.loggedIn, native.authMethod ?? null, native.apiKeySource ?? null, native.apiProvider ?? null, native.loginExpiresAt]);
  const observed = (status: ClaudeCodeAuthStatus) => Object.freeze({ status: Object.freeze(status), fingerprint });
  if (!native.loggedIn) return observed({ state: 'unauthenticated', ...raw, reasonCode: 'claude_code_login_required' });
  const method = classify(native);
  if (method === undefined) return observed({ state: 'unknown', ...raw, reasonCode: 'claude_code_auth_method_unrecognized' });
  const plan = native.authMethod === 'claude.ai' ? planLabel(native.subscriptionType) : undefined;
  const observation = observed({ state: 'authenticated', method, ...raw, ...(plan === undefined ? {} : { planLabel: plan }) });
  if (method !== 'harness_login' || native.apiProvider !== 'firstParty') return observation;
  if (native.authMethod === 'claude.ai' && native.apiKeySource === undefined) return Object.freeze({ ...observation, loginRoute: 'claudeai' });
  if (native.authMethod === 'api_key') return Object.freeze({ ...observation, loginRoute: 'console' });
  return observation;
}

// ------------------------------------------------------------------------------------------------
//                Native Read
// ------------------------------------------------------------------------------------------------

export interface ClaudeCodeStatusReader {
  readonly commandPath: () => string | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly harnessLogs: readonly string[];
  readonly beforeStart?: (signal?: AbortSignal) => Promise<void>;
  readonly registry?: ClaudeCodeProcessRegistry;
  readonly redact: (text: string) => string;
  /** `once` reports a reason code at most once per instance. */
  readonly report: (diagnostic: ProviderDiagnostic, once?: boolean) => void;
}

const UNAVAILABLE: ClaudeCodeAccountObservation = Object.freeze({
  status: Object.freeze({ state: 'unknown', reasonCode: 'claude_code_login_status_unavailable' } as const),
});
const NOT_FOUND: ClaudeCodeAccountObservation = Object.freeze({
  status: Object.freeze({ state: 'unknown', reasonCode: 'claude_code_executable_not_found' } as const),
});

/** Undefined only when the signal stopped the read; every native failure is unknown with one diagnostic. */
export async function observeClaudeCodeAccount(
  reader: ClaudeCodeStatusReader,
  signal: AbortSignal,
): Promise<ClaudeCodeAccountObservation | undefined> {
  const command = reader.commandPath();
  if (command === undefined) return NOT_FOUND;
  const result = await runClaudeCodeAuthCommand({
    command, args: ['auth', 'status', '--json'], cwd: reader.cwd, env: reader.env,
    timeoutMs: reader.timeoutMs, maxBytes: CLAUDE_CODE_AUTH_STATUS_MAX_BYTES, signal,
    ...(reader.beforeStart ? { beforeStart: reader.beforeStart } : {}), ...(reader.registry ? { registry: reader.registry } : {}),
  });
  const facts = { exitCode: result.exitCode, signal: result.signal, stderrBytes: result.stderrBytes, harnessLogs: reader.harnessLogs };
  if (result.groupUnconfirmed) reader.report({ reasonCode: 'claude_code_auth_process_group_unconfirmed', ...facts });
  if (result.kind === 'aborted') return undefined;
  const unavailable = (reasonCode: string) => {
    reader.report({ reasonCode, ...facts });
    return UNAVAILABLE;
  };
  if (result.kind !== 'exited') return unavailable(`claude_code_auth_status_${result.kind}`);
  if (result.exitCode !== 0 && result.exitCode !== 1) return unavailable('claude_code_auth_status_failed');
  const native = parseClaudeCodeAuthStatus(result.stdout);
  if (native === undefined || (native.loggedIn && result.exitCode !== 0)) return unavailable('claude_code_auth_status_malformed');
  const observation = projectClaudeCodeAuthStatus(native, reader.redact);
  if (observation.status.reasonCode === 'claude_code_auth_method_unrecognized') {
    reader.report({ reasonCode: 'claude_code_auth_method_unrecognized', ...facts }, true);
  }
  return observation;
}
