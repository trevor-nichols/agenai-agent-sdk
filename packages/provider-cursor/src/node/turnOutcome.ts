// ------------------------------------------------------------------------------------------------
//                turnOutcome.ts - Original Cursor Local RunResult and owned cancellation evidence
// ------------------------------------------------------------------------------------------------

import type {
  AgentJsonValue, AgentStructuredOutputRequest, AgentStructuredOutputResult, AgentStructuredOutputUnavailableReason,
} from '@agen-ai/agent-protocol';
import { createAgentStructuredOutputCandidate } from '@agen-ai/agent-runtime';
import type { RunResult } from '@cursor/sdk';

import { CursorFailure, cursorError, record } from './native.js';
import { projectCursorNativeShape } from './nativeShape.js';
import type { CursorRun } from './options.js';
import type { createCursorRunSelectionCollector } from './runSelection.js';

export function isCursorAbort(cause: unknown): boolean {
  try {
    return !!cause && typeof cause === 'object' && 'code' in cause && cause.code === 'ABORT_ERR';
  } catch { return false; }
}

/** Aborting send can reject both readers. Only take known, nonnegative counters from the owned handle. */
export function interruptedCursorUsage(run: CursorRun | undefined) {
  try {
    const usage = run?.usage;
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return;
    const counts: Record<string, number> = {};
    for (const name of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
      const value: unknown = Object.getOwnPropertyDescriptor(usage, name)?.value;
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) counts[name] = value;
    }
    return Object.keys(counts).length ? counts : undefined;
  } catch { return undefined; }
}

/** An SDK schema error can contain the private schema or response. Retain the declared code only. */
export function cursorRunFailure(code: unknown) {
  switch (code) {
    case 'run_limit_reached':
      return new CursorFailure(cursorError(code, 'Cursor reached the run limit.', 'execution_limit'));
    case 'structured_output_not_json':
      return new CursorFailure(cursorError(code, 'Cursor did not receive a JSON response.'));
    case 'structured_output_schema_mismatch':
      return new CursorFailure(cursorError(code, 'Cursor reported that the response did not match the requested schema.'));
  }
}

function unavailable(reason: AgentStructuredOutputUnavailableReason): AgentStructuredOutputResult {
  return { kind: 'unavailable', reason };
}

/** Check before stream drain, using the original result only. Do not read an accessor, parse the
 * text fallback, or retain the result for a second attempt at producing a valid object. */
function captureCursorOutput(request: AgentStructuredOutputRequest, result: unknown): AgentStructuredOutputResult {
  try {
    if (!result || typeof result !== 'object') return unavailable('missing_output');
    const descriptor = Object.getOwnPropertyDescriptor(result, 'structuredOutput');
    if (!descriptor) return unavailable('missing_output');
    if (!descriptor.enumerable || !('value' in descriptor)) return unavailable('invalid_json');
    if (descriptor.value === undefined) return unavailable('missing_output');
    const parsed = createAgentStructuredOutputCandidate({
      schema: request.schema, candidate: { kind: 'json_value', value: descriptor.value },
    });
    return parsed.kind === 'json' ? parsed : unavailable(parsed.reason);
  } catch { return unavailable('invalid_json'); }
}

/** Observe the original wait once, before a delayed stream reader or a queued follow-up can
 * change what the provider publishes. Keep the checked value outside the general projection. */
export function createCursorPrimaryResult(selection: ReturnType<typeof createCursorRunSelectionCollector> | undefined,
  output: AgentStructuredOutputRequest | undefined, report: (value: string) => void, closeApprovals?: () => void) {
  let fields: ReadonlyMap<string, unknown> | undefined;
  let candidate: AgentStructuredOutputResult | undefined = output && { kind: 'unavailable', reason: 'incomplete' };
  return {
    get candidate() { return candidate; },
    wait(run: CursorRun) {
      if (!selection) return run.wait();
      try {
        const pending = run.wait();
        void pending.then(value => {
          closeApprovals?.();
          fields = selection.observeResult(value);
          if (output) {
            candidate = captureCursorOutput(output, value);
            fields = new Map(fields).set('structuredOutput', undefined);
          }
        }, () => closeApprovals?.());
        return pending;
      } catch (cause) {
        closeApprovals?.();
        throw cause;
      }
    },
    shape(result: RunResult) {
      const projected = projectCursorNativeShape('runResult', result, report, fields);
      fields = undefined;
      return projected;
    },
  };
}

/** Compare the complete detached candidate against the final credential set. A redacted value
 * could still match the schema, but would no longer be Cursor's original output. */
function safe(value: AgentJsonValue, allow: (text: string) => boolean): boolean {
  const strings: string[] = [];
  function collect(item: AgentJsonValue) {
    if (typeof item === 'string') strings.push(item);
    else if (Array.isArray(item)) item.forEach(collect);
    else if (item && typeof item === 'object') {
      for (const [key, part] of Object.entries(item)) {
        strings.push(key);
        collect(part);
      }
    }
  }
  collect(value);
  return strings.every(allow) && allow(strings.join(''));
}

export function publishCursorOutput(
  candidate: AgentStructuredOutputResult | undefined, outcome: 'completed' | 'canceled' | 'failed',
  code: string | undefined, interrupted: boolean, confirmed: boolean, allow: (text: string) => boolean,
): AgentStructuredOutputResult {
  if (!candidate) return { kind: 'not_requested' };
  if (outcome === 'failed') {
    if (code === 'structured_output_not_json') return unavailable('invalid_json');
    if (code === 'structured_output_schema_mismatch') return unavailable('schema_mismatch');
    return unavailable(code === 'run_limit_reached' ? 'incomplete' : 'provider_error');
  }
  if (interrupted || outcome === 'canceled') return unavailable('incomplete');
  if (!confirmed) return unavailable('provider_error');
  if (candidate.kind !== 'json') return candidate;
  try {
    if (safe(candidate.value, allow)) return candidate;
  } catch { /* The guard could not establish that the original is safe to publish. */ }
  return unavailable('provider_error');
}

export function sumUsage(observations: readonly unknown[]): Readonly<Record<string, number>> | undefined {
  if (!observations.length) return undefined;
  const rows = observations.map(record);
  const names = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
  return Object.fromEntries(names.flatMap((name) => {
    const values = rows.flatMap((row) => typeof row[name] === 'number' && Number.isSafeInteger(row[name]) ? [row[name]] : []);
    return values.length ? [[name, values.reduce((a, b) => a + b, 0)]] : [];
  }));
}
